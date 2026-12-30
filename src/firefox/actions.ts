// act:* on a Playwright page. Validation and shapes come from the vendored normalizeActRequest.
import { setTimeout as delay } from "node:timers/promises";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import type { ElementHandle, Frame, Locator } from "playwright-core";
import {
  resolveActInteractionTimeoutMs,
  resolveActWaitTimeoutMs,
} from "../bundled/browser/act-policy.js";
import type {
  BrowserBatchAbort,
  BrowserBatchActionResult,
} from "../bundled/browser/client-actions-types.js";
import type { BrowserActRequest } from "../bundled/browser/client-actions.types.js";
import {
  normalizeBrowserEvaluateFunctionSource,
  normalizeBrowserWaitFunctionSource,
} from "../bundled/browser/evaluate-source.js";
import { matchBrowserUrlPattern } from "../bundled/browser/url-pattern.js";
import type { FirefoxBrowser } from "./browser.js";
import { DialogBlockedError, type Tab } from "./tab.js";

type Leaf = Exclude<BrowserActRequest, { kind: "batch" }>;
type Click = NonNullable<Parameters<Locator["click"]>[0]>;

export type ActResult = {
  result?: unknown;
  results?: BrowserBatchActionResult[];
  aborted?: BrowserBatchAbort;
};

/** Playwright errors carry a call log and ANSI codes; agents need the reason and the next step. */
export function friendlyError(error: unknown, target: string): Error {
  const message = formatErrorMessage(error).replace(/\u001b\[[0-9;]*m/g, "");
  if (message.includes("strict mode violation")) {
    const count = /resolved to (\d+) elements/.exec(message)?.[1] ?? "multiple";
    return new Error(
      `Selector "${target}" matched ${count} elements. Run a new snapshot to get updated refs, or use a different ref.`,
      { cause: error },
    );
  }
  if (/Timeout \d+ms exceeded/.test(message)) {
    return /intercepts pointer events|not visible|outside of the viewport|not enabled|not stable/.test(
      message,
    )
      ? new Error(
          `Element "${target}" is not interactable (hidden, disabled or covered). Try scrolling it into view, closing overlays, or re-snapshotting.`,
          { cause: error },
        )
      : new Error(
          `Element "${target}" not found or not visible. Run a new snapshot to see current page elements.`,
          { cause: error },
        );
  }
  return error instanceof Error ? error : new Error(message);
}

/** Runs agent source as a page expression, so a page's CSP cannot forbid it. */
export async function evaluateSource(
  tab: Tab,
  source: string,
  options: { ref?: string; timeoutMs?: number; mainWorldPrefix: string },
): Promise<unknown> {
  const timeoutMs = Math.max(1_000, Math.min(120_000, options.timeoutMs ?? 20_000));
  const fn = normalizeBrowserEvaluateFunctionSource(
    source,
    options.ref ? { argumentName: "el" } : undefined,
  );
  // Playwright sends a function's source text to the page. This stand-in only carries the text: the agent's
  // code must never be parsed or run in the Gateway.
  const carrier = Object.assign(() => {}, { toString: () => fn }) as unknown as (
    element: Element,
  ) => unknown;
  const work = options.ref
    ? tab.locate({ ref: options.ref }).evaluate(carrier)
    : tab.page.evaluate(`${options.mainWorldPrefix}(${fn})()`);
  work.catch(() => {});
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`evaluate timed out after ${timeoutMs}ms`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

/** Stock Firefox turns a remote double click into two single ones, so send the missing dblclick event. */
async function doubleClick(element: ElementHandle | null, click: () => Promise<void>): Promise<void> {
  const seen = await element?.evaluateHandle((node) => {
    const state = { fired: false };
    node.addEventListener("dblclick", () => (state.fired = true), { once: true, capture: true });
    return state;
  });
  await click();
  // A failed read means the first click already left the page.
  if (seen && !(await seen.evaluate((state) => state.fired).catch(() => true))) {
    await element!.dispatchEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 });
  }
}

/** Stock Firefox does not start an HTML drag from remote mouse input, so send draggable elements the events. */
async function dispatchHtmlDrag(source: Locator, target: Locator, timeout: number): Promise<void> {
  const from = await source.elementHandle({ timeout });
  const to = await target.elementHandle({ timeout });
  try {
    await from!.evaluate((start, end) => {
      const item = (start as Element).closest('[draggable="true"]');
      if (!item || !end) {
        return; // plain mouse dragging already did the work
      }
      const dataTransfer = new DataTransfer();
      const fire = (element: Element, type: string) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            dataTransfer,
            clientX: x + width / 2,
            clientY: y + height / 2,
          }),
        );
      };
      if (fire(item, "dragstart")) {
        fire(end as Element, "dragenter");
        if (!fire(end as Element, "dragover")) {
          fire(end as Element, "drop"); // a target accepts by cancelling dragover
        }
      }
      fire(item, "dragend");
    }, to);
  } finally {
    await Promise.all([from?.dispose(), to?.dispose()]);
  }
}

export class ActionRunner {
  constructor(
    private readonly browser: FirefoxBrowser,
    private readonly tab: Tab,
    private readonly signal?: AbortSignal,
  ) {}

  /** Camoufox evaluates in an isolated world unless asked for the page's own; the bundled tool uses the latter. */
  private get mainWorldPrefix(): string {
    return this.browser.profile.kind === "camoufox" ? "mw:" : "";
  }

  async run(action: BrowserActRequest): Promise<ActResult> {
    if (action.kind === "batch") {
      return await this.batch(action.actions, action.stopOnError);
    }
    const result = await this.tab.raceDialog(this.single(action));
    return action.kind === "evaluate" ? { result } : {};
  }

  private async batch(actions: BrowserActRequest[], stopOnError?: boolean): Promise<ActResult> {
    const { page } = this.tab;
    const results: BrowserBatchActionResult[] = [];
    let navigated = false;
    const onNavigated = (frame: Frame) => {
      navigated ||= frame === page.mainFrame();
    };
    const finish = (reason: BrowserBatchAbort["reason"], afterAction: number): ActResult => {
      const skipped = actions.length - afterAction;
      return skipped
        ? { results, aborted: { reason, afterAction, url: page.url(), skipped } }
        : { results };
    };
    page.on("framenavigated", onNavigated);
    try {
      for (const [index, action] of actions.entries()) {
        this.signal?.throwIfAborted();
        try {
          const nested = await this.run(action);
          const failed = nested.results?.find((entry) => !entry.ok);
          if (failed) {
            throw new Error(failed.error);
          }
          results.push({ ok: true });
        } catch (error) {
          if (error instanceof DialogBlockedError) {
            throw error;
          }
          results.push({ ok: false, error: formatErrorMessage(error) });
        }
        if (page.isClosed()) {
          return finish("closed", index + 1);
        }
        if (navigated) {
          Object.assign(results.at(-1)!, { navigated: true, url: page.url() });
          return finish("navigation", index + 1);
        }
        if (!results.at(-1)!.ok && stopOnError !== false) {
          break;
        }
      }
      return { results };
    } finally {
      page.off("framenavigated", onNavigated);
    }
  }

  private async withElement(
    action: { ref?: string; selector?: string; timeoutMs?: number },
    run: (locator: Locator, timeout: number) => Promise<unknown>,
  ): Promise<void> {
    const locator = this.tab.locate(action);
    try {
      await run(locator, resolveActInteractionTimeoutMs(action.timeoutMs));
    } catch (error) {
      throw friendlyError(error, action.ref ?? action.selector!);
    }
  }

  private async single(action: Leaf): Promise<unknown> {
    const { page } = this.tab;
    switch (action.kind) {
      case "click":
        await this.withElement(action, async (locator, timeout) => {
          if (action.delayMs) {
            await locator.hover({ timeout });
            await delay(action.delayMs, undefined, { signal: this.signal });
          }
          const options = {
            timeout,
            button: action.button as Click["button"],
            modifiers: action.modifiers as Click["modifiers"],
          };
          if (action.doubleClick) {
            await doubleClick(await locator.elementHandle({ timeout }), () =>
              locator.dblclick(options),
            );
          } else {
            await locator.click(options);
          }
        });
        return;
      case "clickCoords": {
        const options = { button: action.button as Click["button"], delay: action.delayMs ?? 0 };
        if (action.doubleClick) {
          const hit = await page.evaluateHandle(
            ({ x, y }) => document.elementFromPoint(x, y),
            { x: action.x, y: action.y },
          );
          await doubleClick(hit.asElement() as ElementHandle | null, () =>
            page.mouse.dblclick(action.x, action.y, options),
          );
        } else {
          await page.mouse.click(action.x, action.y, options);
        }
        return;
      }
      case "type":
        await this.withElement(action, async (locator, timeout) => {
          if (action.slowly) {
            await locator.click({ timeout });
            await locator.pressSequentially(action.text, {
              delay: 75,
              timeout: timeout + action.text.length * 150,
            });
          } else {
            await locator.fill(action.text, { timeout });
          }
          if (action.submit) {
            await locator.press("Enter", { timeout });
          }
        });
        return;
      case "insertText":
        await page.keyboard.insertText(action.text);
        return;
      case "press":
        await page.keyboard.press(action.key, { delay: action.delayMs ?? 0 });
        return;
      case "hover":
        await this.withElement(action, (locator, timeout) => locator.hover({ timeout }));
        return;
      case "scrollIntoView":
        await this.withElement(action, (locator, timeout) =>
          locator.scrollIntoViewIfNeeded({ timeout }),
        );
        return;
      case "drag": {
        const from = { ref: action.startRef, selector: action.startSelector };
        const to = { ref: action.endRef, selector: action.endSelector };
        const target = this.tab.locate(to);
        await this.withElement({ ...from, timeoutMs: action.timeoutMs }, async (locator, timeout) => {
          try {
            await locator.dragTo(target, { timeout });
            if (this.browser.profile.kind === "firefox") {
              await dispatchHtmlDrag(locator, target, timeout);
            }
          } catch (error) {
            await page.mouse.up().catch(() => {}); // never leave the button held down
            throw error;
          }
        });
        return;
      }
      case "select":
        await this.withElement(action, (locator, timeout) =>
          locator.selectOption(action.values, { timeout }),
        );
        return;
      case "fill":
        for (const field of action.fields) {
          await this.withElement({ ref: field.ref, timeoutMs: action.timeoutMs }, (locator, timeout) =>
            field.type === "checkbox" || field.type === "radio"
              ? locator.setChecked([true, 1, "1", "true"].includes(field.value ?? ""), { timeout })
              : locator.fill(String(field.value ?? ""), { timeout }),
          );
        }
        return;
      case "resize":
        await page.setViewportSize({ width: action.width, height: action.height });
        return;
      case "wait":
        await this.wait(action);
        return;
      case "evaluate":
        return await evaluateSource(this.tab, action.fn, {
          ref: action.ref,
          timeoutMs: action.timeoutMs,
          mainWorldPrefix: this.mainWorldPrefix,
        });
      case "close":
        await this.browser.closeTab(this.tab);
        return;
    }
  }

  private async wait(action: Extract<Leaf, { kind: "wait" }>): Promise<void> {
    const { page } = this.tab;
    const timeout = resolveActWaitTimeoutMs(action.timeoutMs);
    if (action.timeMs) {
      await delay(action.timeMs, undefined, { signal: this.signal });
    }
    if (action.text) {
      await page.getByText(action.text).first().waitFor({ state: "visible", timeout });
    }
    if (action.textGone) {
      await page.getByText(action.textGone).first().waitFor({ state: "hidden", timeout });
    }
    if (action.selector) {
      await page.locator(action.selector).first().waitFor({ state: "visible", timeout });
    }
    if (action.url) {
      const pattern = action.url;
      await page.waitForURL((url) => matchBrowserUrlPattern(pattern, url.href, { playwright: true }), {
        timeout,
      });
    }
    if (action.loadState) {
      await page.waitForLoadState(action.loadState, { timeout });
    }
    if (action.fn) {
      const source = normalizeBrowserWaitFunctionSource(action.fn);
      const deadline = Date.now() + timeout;
      while (!(await evaluateSource(this.tab, source, { mainWorldPrefix: this.mainWorldPrefix }))) {
        if (Date.now() >= deadline) {
          throw new Error(`Timeout ${timeout}ms exceeded while waiting for fn to return true.`);
        }
        await delay(100, undefined, { signal: this.signal });
      }
    }
  }
}
