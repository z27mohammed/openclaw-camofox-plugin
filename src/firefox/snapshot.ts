// Page snapshots with refs. Playwright's AI aria snapshot works the same on Firefox; formatting, field
// redaction, limits and [new] marks are the vendored bundled code, so output looks the same to agents.
import type { FrameLocator, Page } from "playwright-core";
import type { AriaSnapshotNode } from "../bundled/browser/cdp-ax.js";
import {
  buildRoleSnapshotFromAiSnapshot,
  finalizeRoleSnapshot,
  findAiSnapshotFrameRefs,
  getRoleSnapshotIdentityKeys,
  redactAiSnapshotFieldValues,
  type RoleSnapshotResult,
} from "../bundled/browser/pw-role-snapshot.js";
import type { resolveSnapshotPlan } from "../bundled/browser/routes/agent.snapshot.plan.js";
import {
  describeSnapshotFields,
  isSensitiveFieldDescriptor,
  SensitiveSnapshotValues,
  SNAPSHOT_FIELD_POLICY,
} from "../bundled/browser/sensitive-field-values.js";
import { appendSnapshotUrls, type SnapshotUrlEntry } from "../bundled/browser/snapshot-urls.js";
import type { Tab } from "./tab.js";

type SnapshotPlan = ReturnType<typeof resolveSnapshotPlan>;

const DEFAULT_ARIA_LIMIT = 500;
const FIELD_SELECTOR = `input[type="password" i], input[${SNAPSHOT_FIELD_POLICY.passwordMarker}], input[autocomplete], textarea[autocomplete]`;

async function readRedacted(
  scope: Page | FrameLocator,
  selector: string,
  timeout: number,
): Promise<{ text: string; sensitive: SensitiveSnapshotValues; maskedLinks: Set<string> }> {
  const root = scope.locator(selector || ":root").first();
  // Playwright wraps :root in a "document" line, which the bundled browser's snapshots do not have.
  const raw = (await root.ariaSnapshot({ mode: "ai", timeout })).replace(
    /^- document(?: \[[^\]]+\])*:\n([\s\S]*)$/,
    (_all, body: string) => body.replace(/^ {2}/gm, ""),
  );
  const sensitive = new SensitiveSnapshotValues();
  const maskedLinks = new Set<string>();
  const documents = [
    scope,
    ...findAiSnapshotFrameRefs(raw).map((ref) => scope.frameLocator(`aria-ref=${ref}`)),
  ];
  await Promise.all(
    documents.map(async (document) => {
      const fields = await document
        .locator(FIELD_SELECTOR)
        .evaluateAll(describeSnapshotFields, { ...SNAPSHOT_FIELD_POLICY, visibleOnly: true });
      for (const field of fields) {
        if (field === null || (field && isSensitiveFieldDescriptor(field))) {
          sensitive.addObservedValue(field?.value ?? null);
        }
      }
    }),
  );
  const text = await redactAiSnapshotFieldValues(
    raw,
    async (ref) => {
      const fields = await scope
        .locator(`aria-ref=${ref}`)
        .evaluate(
          describeSnapshotFields as (element: Element, policy: object) => ReturnType<typeof describeSnapshotFields>,
          { ...SNAPSHOT_FIELD_POLICY, metadataOnly: true },
          { timeout },
        )
        .catch(() => null);
      return fields?.[0] ?? null;
    },
    sensitive,
    maskedLinks,
  );
  return { text, sensitive, maskedLinks };
}

async function collectLinks(
  scope: Page | FrameLocator,
  masked: ReadonlySet<string>,
): Promise<SnapshotUrlEntry[]> {
  const maskedUrls = new Set(
    await Promise.all(
      [...masked].map((ref) =>
        scope
          .locator(`aria-ref=${ref}`)
          .evaluate((element) => (element as HTMLAnchorElement).href)
          .catch(() => ""),
      ),
    ),
  );
  const links = await scope.locator("a[href]").evaluateAll((anchors) => {
    const seen = new Set<string>();
    return (anchors as HTMLAnchorElement[])
      .flatMap((anchor) => {
        const url = anchor.href;
        if (!url || seen.has(url)) {
          return [];
        }
        seen.add(url);
        const ariaLabel = anchor.getAttribute("aria-label")?.trim().slice(0, 121);
        const text = (anchor.textContent || ariaLabel || "").replace(/\s+/g, " ").trim();
        return [{ url, text: text.slice(0, 121) || url, ...(ariaLabel ? { ariaLabel } : {}) }];
      })
      .slice(0, 100);
  });
  return links.map((link) => ({ ...link, masked: maskedUrls.has(link.url) }));
}

export async function takeSnapshot(tab: Tab, plan: SnapshotPlan): Promise<RoleSnapshotResult> {
  const timeout = Math.max(500, Math.min(60_000, plan.timeoutMs ?? 20_000));
  const documentId = tab.documentId;
  const scope = plan.frameSelectorValue
    ? tab.page.frameLocator(plan.frameSelectorValue)
    : tab.page;
  if (plan.selectorValue && !(await scope.locator(plan.selectorValue).count())) {
    tab.refs.clear();
    return finalizeRoleSnapshot({
      snapshot: plan.interactive ? "(no interactive elements)" : "(empty)",
      refs: {},
    });
  }
  const { text, sensitive, maskedLinks } = await readRedacted(
    scope,
    plan.selectorValue ?? "",
    timeout,
  );
  const built = buildRoleSnapshotFromAiSnapshot(
    text,
    plan.wantsRoleSnapshot
      ? { interactive: plan.interactive, compact: plan.compact, maxDepth: plan.depth }
      : undefined,
  );
  if (plan.urls) {
    built.snapshot = appendSnapshotUrls(
      built.snapshot,
      await collectLinks(scope, maskedLinks),
      sensitive,
    );
  }
  if (tab.documentId !== documentId) {
    throw new Error("Frame changed while its browser snapshot was being captured; retry.");
  }
  // [new] marks compare like with like: the same document and the same snapshot options.
  const family = JSON.stringify([
    plan.interactive,
    plan.compact,
    plan.depth,
    plan.selectorValue,
    plan.frameSelectorValue,
    plan.urls,
    plan.resolvedMaxChars,
  ]);
  const previousKeys = tab.snapshotKeys.get(family);
  const result = finalizeRoleSnapshot({
    ...built,
    maxChars: plan.resolvedMaxChars,
    limit: plan.limit,
    ...(previousKeys ? { delta: { mode: "aria" as const, previousKeys } } : {}),
  });
  tab.snapshotKeys.set(family, getRoleSnapshotIdentityKeys(result.refs, "aria"));
  tab.refScope = scope;
  tab.refs = new Map(Object.entries(result.refs));
  return result;
}

/** format=aria: the same tree as a flat node list. */
export async function takeAriaNodes(
  tab: Tab,
  plan: SnapshotPlan,
): Promise<{ nodes: AriaSnapshotNode[]; truncated?: true }> {
  const { snapshot, refs } = await takeSnapshot(tab, {
    ...plan,
    wantsRoleSnapshot: false,
    resolvedMaxChars: undefined,
    limit: undefined,
  });
  const limit = Math.max(1, Math.min(2_000, plan.limit ?? DEFAULT_ARIA_LIMIT));
  const nodes = snapshot.split("\n").flatMap((line): AriaSnapshotNode[] => {
    const ref = /\[ref=([^\]]+)\]/.exec(line)?.[1];
    const entry = ref ? refs[ref] : undefined;
    if (!ref || !entry) {
      return [];
    }
    const value = /(?:^|\]|"): (\S.*)$/.exec(line)?.[1];
    return [
      {
        ref,
        role: entry.role,
        name: entry.name ?? "",
        ...(value ? { value } : {}),
        depth: Math.floor((line.length - line.trimStart().length) / 2),
      },
    ];
  });
  return nodes.length > limit ? { nodes: nodes.slice(0, limit), truncated: true } : { nodes };
}
