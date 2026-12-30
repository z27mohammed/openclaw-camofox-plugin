// A scripted OpenAI-compatible model. OpenClaw runs its normal agent loop against it: the script decides
// the next `browser` call from the last tool result, refs and all, just like a model would. That makes the
// run repeatable in CI; it proves the tool path, not any real model's judgement.
import http from "node:http";

export async function startModel() {
  let script = [];
  let position = 0;
  const transcript = [];
  const offered = new Set();

  const contentText = (content) =>
    typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!req.url.endsWith("/chat/completions")) {
      return res.end(JSON.stringify({ object: "list", data: [{ id: "scripted", object: "model" }] }));
    }
    const request = JSON.parse(Buffer.concat(chunks).toString());
    for (const tool of request.tools ?? []) offered.add(tool.function?.name);
    const last = request.messages.at(-1);
    const result = last?.role === "tool" ? contentText(last.content) : "";
    if (last?.role === "tool") transcript.push({ result: result.slice(0, 4_000) });
    let message;
    try {
      const step = script[position];
      position += 1;
      const next = step ? step(result) : "DONE";
      message =
        typeof next === "string"
          ? { content: next }
          : { tool_calls: [{ index: 0, id: `call_${position}_${Date.now()}`, type: "function", function: { name: "browser", arguments: JSON.stringify(next) } }] };
      transcript.push({ call: next });
    } catch (error) {
      message = { content: `SCRIPT FAILED at step ${position}: ${error.message}` };
      transcript.push({ failed: message.content });
    }
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "scripted" };
    const finish = message.tool_calls ? "tool_calls" : "stop";
    if (!request.stream) {
      return res.setHeader("content-type", "application/json").end(
        JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: null, ...message }, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      );
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (chunk) => res.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: "assistant", ...message }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    send({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    transcript,
    /** Names of every tool OpenClaw has shown the model. */
    offered,
    /** Each step gets the previous tool result and returns browser arguments, or final text. */
    run(steps) {
      script = steps;
      position = 0;
      transcript.length = 0;
    },
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
