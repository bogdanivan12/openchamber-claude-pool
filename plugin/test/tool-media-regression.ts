/**
 * Regression: images and PDFs from OpenCode tool results reach Claude as MCP
 * image / resource blocks when a parked turn resumes, including media that
 * OpenCode promoted into its synthetic "Attached media from tool result:"
 * user message. (Ported from the fork's 906cb03 + 62a8f7c.)
 *
 * Run: bun test/tool-media-regression.ts
 */
import {
  assert,
  bashTool,
  callTool,
  mockHandle,
  startMockedProxy,
  textDelta,
} from "./helpers.ts";

const png = "iVBORw0KGgo=";
const pdf = "JVBERi0xLjQK";

async function main() {
  const {
    openaiToolResultToMcpContent,
    SYNTHETIC_TOOL_MEDIA_PROMPT,
    isSyntheticToolMediaMessage,
    collectSteering,
    latestUserPrompt,
  } = await import("../src/prompt.ts");

  // OpenCode 2.x promotes tool media as a text-less user message right after
  // the tool results. It is tool output, not a message from the user: no
  // steering, and the prompt stays the user's real request.
  {
    const messages = [
      { role: "user", content: "Take a screenshot of the page" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Image read successfully" },
      { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] },
    ];
    assert.equal(isSyntheticToolMediaMessage(messages[3]!, messages[2]!), true);
    assert.deepEqual(collectSteering(messages as any), []);
    assert.equal(latestUserPrompt(messages as any), "Take a screenshot of the page");
    // A text-less image the user sends outside a tool step is still theirs.
    assert.equal(isSyntheticToolMediaMessage(messages[3]!, messages[0]!), false);
  }

  // The MCP result shape uses { data, mimeType }, not Anthropic's { source }.
  assert.deepEqual(
    openaiToolResultToMcpContent([
      { type: "text", text: "Image read successfully" },
      { type: "file", file: { filename: "pixel.png", file_data: `data:image/png;base64,${png}` } },
    ]),
    [
      { type: "text", text: "Image read successfully" },
      { type: "image", data: png, mimeType: "image/png" },
    ],
  );
  // PDFs become embedded resource blobs; URL media degrades to a text note.
  assert.deepEqual(
    openaiToolResultToMcpContent([
      { type: "file", file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${pdf}` } },
      { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    ]),
    [
      {
        type: "resource",
        resource: { uri: "opencode://tool-result/attachment-1.pdf", mimeType: "application/pdf", blob: pdf },
      },
      {
        type: "text",
        text: "[Image attachment could not be relayed inline; source URL: https://example.com/a.png]",
      },
    ],
  );
  assert.deepEqual(openaiToolResultToMcpContent("plain"), [{ type: "text", text: "plain" }]);

  const { post, proxy } = await startMockedProxy("media");

  // Mock turn: call bash, capture the MCP result Claude receives, finish.
  async function run(session: string, toolContent: unknown, after: unknown[]) {
    let received: Array<Record<string, any>> | null = null;
    proxy.setClaudeQueryStarter(async (params) =>
      mockHandle(
        (async function* () {
          yield { type: "system", subtype: "init", session_id: `${session}-sess` };
          const res = await callTool(params, "bash", { command: "cat" });
          received = res.content;
          yield { type: "user", message: { role: "user", content: [] } };
          yield textDelta("DONE");
          yield { type: "result", is_error: false, usage: {} };
        })(),
      ),
    );
    const first = (await (await post(session, {
      tools: [bashTool],
      messages: [{ role: "user", content: "read it" }],
    })).json()) as any;
    const call = first.choices[0].message.tool_calls[0];
    const resume = (await (await post(session, {
      tools: [bashTool],
      messages: [
        { role: "user", content: "read it" },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: toolContent },
        ...after,
      ],
    })).json()) as any;
    assert.match(String(resume.choices[0].message.content), /DONE/);
    return received as Array<Record<string, any>> | null;
  }

  try {
    const inline = await run(
      "media-inline",
      [
        { type: "text", text: "PDF read" },
        { type: "file", file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${pdf}` } },
      ],
      [],
    );
    assert.deepEqual(inline?.map((b) => b.type), ["text", "resource"]);
    assert.equal(inline?.[1]?.resource.blob, pdf);

    const promoted = await run("media-promoted", "Image read successfully", [
      {
        role: "user",
        content: [
          { type: "text", text: SYNTHETIC_TOOL_MEDIA_PROMPT },
          { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
        ],
      },
    ]);
    assert.deepEqual(promoted, [
      { type: "text", text: "Image read successfully" },
      { type: "image", data: png, mimeType: "image/png" },
    ]);

    // M1: OpenCode 2.x promoted tool media merged with <system-update> forwards
    // both the image and the update text without wrapping either as user steering.
    const promotedWithUpdate = await run("media-promoted-update", "Image read successfully", [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
          { type: "text", text: "<system-update>cwd=/work</system-update>" },
        ],
      },
    ]);
    assert.deepEqual(promotedWithUpdate, [
      { type: "text", text: "Image read successfully" },
      { type: "image", data: png, mimeType: "image/png" },
      { type: "text", text: "<system-update>cwd=/work</system-update>" },
    ]);

    // N1: When parallel tool results arrive split (last-listed call answered
    // first), promoted media + <system-update> attach to the still-pending call.
    {
      const receivedByCall: Record<string, Array<Record<string, any>>> = {};
      proxy.setClaudeQueryStarter(async (params) =>
        mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-split-sess" };
            const [resA, resB] = await Promise.all([
              callTool(params, "bash", { command: "a" }).then((r) => {
                receivedByCall.a = r.content;
                return r;
              }),
              callTool(params, "bash", { command: "b" }).then((r) => {
                receivedByCall.b = r.content;
                return r;
              }),
            ]);
            assert.ok(resA && resB);
            yield { type: "user", message: { role: "user", content: [] } };
            yield textDelta("DONE");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        ),
      );
      const first = (await (await post("media-split", {
        tools: [bashTool],
        messages: [{ role: "user", content: "read both" }],
      })).json()) as any;
      const [callA, callB] = first.choices[0].message.tool_calls;
      await post("media-split", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
        ],
      });
      const resume = (await (await post("media-split", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callA.id, content: "r0" },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
              { type: "text", text: "<system-update>cwd=/work</system-update>" },
            ],
          },
        ],
      })).json()) as any;
      assert.match(String(resume.choices[0].message.content), /DONE/);
      assert.deepEqual(receivedByCall.b, [{ type: "text", text: "r1" }]);
      assert.deepEqual(receivedByCall.a, [
        { type: "text", text: "r0" },
        { type: "text", text: "Media attached to the tool results of this step:" },
        { type: "image", data: png, mimeType: "image/png" },
        { type: "text", text: "<system-update>cwd=/work</system-update>" },
      ]);
    }

    // R3: When split results repeat already-forwarded promoted media and
    // <system-update>, only newly-arrived media is attached to the pending call.
    {
      const png2 = "iVBORw0KGgoAAAANSUhEUg==";
      const receivedByCall: Record<string, Array<Record<string, any>>> = {};
      proxy.setClaudeQueryStarter(async (params) =>
        mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-split-dedup-sess" };
            const [resA, resB] = await Promise.all([
              callTool(params, "bash", { command: "a" }).then((r) => {
                receivedByCall.a = r.content;
                return r;
              }),
              callTool(params, "bash", { command: "b" }).then((r) => {
                receivedByCall.b = r.content;
                return r;
              }),
            ]);
            assert.ok(resA && resB);
            yield { type: "user", message: { role: "user", content: [] } };
            yield textDelta("DONE");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        ),
      );
      const first = (await (await post("media-split-dedup", {
        tools: [bashTool],
        messages: [{ role: "user", content: "read both" }],
      })).json()) as any;
      const [callA, callB] = first.choices[0].message.tool_calls;
      await post("media-split-dedup", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
              { type: "text", text: "<system-update>cwd=/work</system-update>" },
            ],
          },
        ],
      });
      const resume = (await (await post("media-split-dedup", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callA.id, content: "r0" },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png2}` } },
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
              { type: "text", text: "<system-update>cwd=/work</system-update>" },
            ],
          },
        ],
      })).json()) as any;
      assert.match(String(resume.choices[0].message.content), /DONE/);
      assert.deepEqual(receivedByCall.b, [
        { type: "text", text: "r1" },
        { type: "image", data: png, mimeType: "image/png" },
        { type: "text", text: "<system-update>cwd=/work</system-update>" },
      ]);
      assert.deepEqual(receivedByCall.a, [
        { type: "text", text: "r0" },
        { type: "text", text: "Media attached to the tool results of this step:" },
        { type: "image", data: png2, mimeType: "image/png" },
      ]);
    }

    // R3 (PDF URI shift): When a new attachment is inserted ahead of an
    // already-forwarded PDF in a split result, its generated attachment-N URI
    // changes, but it must still be deduplicated.
    {
      const receivedByCall: Record<string, Array<Record<string, any>>> = {};
      proxy.setClaudeQueryStarter(async (params) =>
        mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-split-pdf-sess" };
            const [resA, resB] = await Promise.all([
              callTool(params, "bash", { command: "a" }).then((r) => {
                receivedByCall.a = r.content;
                return r;
              }),
              callTool(params, "bash", { command: "b" }).then((r) => {
                receivedByCall.b = r.content;
                return r;
              }),
            ]);
            assert.ok(resA && resB);
            yield { type: "user", message: { role: "user", content: [] } };
            yield textDelta("DONE");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        ),
      );
      const first = (await (await post("media-split-pdf", {
        tools: [bashTool],
        messages: [{ role: "user", content: "read both" }],
      })).json()) as any;
      const [callA, callB] = first.choices[0].message.tool_calls;
      await post("media-split-pdf", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
          {
            role: "user",
            content: [
              { type: "file", file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${pdf}` } },
            ],
          },
        ],
      });
      const resume = (await (await post("media-split-pdf", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callA.id, content: "r0" },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
              { type: "file", file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${pdf}` } },
            ],
          },
        ],
      })).json()) as any;
      assert.match(String(resume.choices[0].message.content), /DONE/);
      assert.deepEqual(receivedByCall.b, [
        { type: "text", text: "r1" },
        {
          type: "resource",
          resource: { uri: "opencode://tool-result/attachment-1.pdf", mimeType: "application/pdf", blob: pdf },
        },
      ]);
      assert.deepEqual(receivedByCall.a, [
        { type: "text", text: "r0" },
        { type: "text", text: "Media attached to the tool results of this step:" },
        { type: "image", data: png, mimeType: "image/png" },
      ]);
    }

    // R3 (narrowed tool_calls): When the second split request narrows
    // assistant.tool_calls to only the remaining pending call, already-forwarded
    // media must still be deduplicated.
    {
      const png2 = "iVBORw0KGgoAAAANSUhEUg==";
      const receivedByCall: Record<string, Array<Record<string, any>>> = {};
      proxy.setClaudeQueryStarter(async (params) =>
        mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-split-narrow-sess" };
            const [resA, resB] = await Promise.all([
              callTool(params, "bash", { command: "a" }).then((r) => {
                receivedByCall.a = r.content;
                return r;
              }),
              callTool(params, "bash", { command: "b" }).then((r) => {
                receivedByCall.b = r.content;
                return r;
              }),
            ]);
            assert.ok(resA && resB);
            yield { type: "user", message: { role: "user", content: [] } };
            yield textDelta("DONE");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        ),
      );
      const first = (await (await post("media-split-narrow", {
        tools: [bashTool],
        messages: [{ role: "user", content: "read both" }],
      })).json()) as any;
      const [callA, callB] = first.choices[0].message.tool_calls;
      await post("media-split-narrow", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA, callB] },
          { role: "tool", tool_call_id: callB.id, content: "r1" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
            ],
          },
        ],
      });
      const resume = (await (await post("media-split-narrow", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "read both" },
          { role: "assistant", content: null, tool_calls: [callA] },
          { role: "tool", tool_call_id: callA.id, content: "r0" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png2}` } },
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
            ],
          },
        ],
      })).json()) as any;
      assert.match(String(resume.choices[0].message.content), /DONE/);
      assert.deepEqual(receivedByCall.b, [
        { type: "text", text: "r1" },
        { type: "image", data: png, mimeType: "image/png" },
      ]);
      assert.deepEqual(receivedByCall.a, [
        { type: "text", text: "r0" },
        { type: "image", data: png2, mimeType: "image/png" },
      ]);
    }

    // Round 5: Overlapping resume requests for the same tool result must claim
    // tool resolution and stream continuation once; the duplicate gets 409.
    {
      const { spawnSync } = await import("node:child_process");
      const pyRes = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          [
            "import io, base64",
            "from PIL import Image",
            "im = Image.new('RGB', (2000, 1200), (100, 140, 180))",
            "px = im.load()",
            "for x in range(0, 2000, 16):",
            "  for y in range(1200): px[x, y] = (20, 40, 80)",
            "b = io.BytesIO(); im.save(b, format='PNG')",
            "print(base64.b64encode(b.getvalue()).decode())",
          ].join("\n"),
        ],
        { encoding: "utf8" },
      );
      if (pyRes.status === 0 && pyRes.stdout.trim()) {
        const bigPng = pyRes.stdout.trim();
        let resolveCount = 0;
        let queryStarts = 0;
        proxy.setClaudeQueryStarter(async (params) => {
          queryStarts++;
          return mockHandle(
            (async function* () {
              yield { type: "system", subtype: "init", session_id: "media-overlap-sess" };
              const res = await callTool(params, "bash", { command: "shot" });
              resolveCount++;
              assert.ok(res.content.some((b: any) => b.type === "image"));
              yield { type: "user", message: { role: "user", content: [] } };
              yield textDelta("DONE");
              yield { type: "result", is_error: false, usage: {} };
            })(),
          );
        });
        const first = (await (await post("media-overlap", {
          tools: [bashTool],
          messages: [{ role: "user", content: "shot" }],
        })).json()) as any;
        const call = first.choices[0].message.tool_calls[0];
        const body = {
          tools: [bashTool],
          messages: [
            { role: "user", content: "shot" },
            { role: "assistant", content: null, tool_calls: [call] },
            {
              role: "tool",
              tool_call_id: call.id,
              content: [
                { type: "text", text: "Image read successfully" },
                { type: "file", uri: `data:image/png;base64,${bigPng}`, mime: "image/png" },
              ],
            },
          ],
        };
        const [r1, r2] = await Promise.all([
          post("media-overlap", body),
          post("media-overlap", body),
        ]);
        const statuses = [r1.status, r2.status].sort();
        assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409, got ${statuses.join(",")}`);
        const okRes = r1.status === 200 ? r1 : r2;
        const okJson = (await okRes.json()) as any;
        assert.match(String(okJson.choices[0].message.content), /DONE/);
        assert.equal(resolveCount, 1, "overlapping resume resolves tool exactly once");
        assert.equal(queryStarts, 1, "overlapping resume never starts a second query");
      }
    }

    // Round 6 (High): An identical retry carrying already-forwarded steering
    // while the continuation is still draining returns 409 instead of stopping
    // the active turn in startNewTurn.
    {
      let releaseDrain!: () => void;
      const drainBarrier = new Promise<void>((resolve) => {
        releaseDrain = resolve;
      });
      let signalStarted!: () => void;
      const startedBarrier = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let queryStarts = 0;
      proxy.setClaudeQueryStarter(async (params) => {
        queryStarts++;
        return mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-drain-retry-sess" };
            await callTool(params, "bash", { command: "run" });
            yield { type: "user", message: { role: "user", content: [] } };
            signalStarted();
            await drainBarrier;
            yield textDelta("DRAINED_OK");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        );
      });
      const first = (await (await post("media-drain-retry", {
        tools: [bashTool],
        messages: [{ role: "user", content: "go" }],
      })).json()) as any;
      const call = first.choices[0].message.tool_calls[0];
      const resumeBody = {
        tools: [bashTool],
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: null, tool_calls: [call] },
          { role: "tool", tool_call_id: call.id, content: "ok" },
          { role: "user", content: "keep it short" },
        ],
      };
      const firstResumePromise = post("media-drain-retry", resumeBody);
      await startedBarrier;
      const duplicateRetry = await post("media-drain-retry", resumeBody);
      assert.equal(duplicateRetry.status, 409, "retry with already-forwarded steering returns 409 while draining");
      releaseDrain();
      const firstResume = await firstResumePromise;
      assert.equal(firstResume.status, 200);
      const firstJson = (await firstResume.json()) as any;
      assert.match(String(firstJson.choices[0].message.content), /DRAINED_OK/);
      assert.equal(queryStarts, 1, "active bridge was not stopped by duplicate retry");
    }

    // Round 8 (High): A fresh replacement request with NO matching claimed tool
    // result while the old continuation is draining must NOT get 409.
    {
      let releaseDrain!: () => void;
      const drainBarrier = new Promise<void>((resolve) => {
        releaseDrain = resolve;
      });
      let signalStarted!: () => void;
      const startedBarrier = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let queryStarts = 0;
      proxy.setClaudeQueryStarter(async (params) => {
        queryStarts++;
        const turnNum = queryStarts;
        return mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: `media-replace-sess-${turnNum}` };
            if (turnNum === 1) {
              await callTool(params, "bash", { command: "run" });
              yield { type: "user", message: { role: "user", content: [] } };
              signalStarted();
              await drainBarrier;
              yield textDelta("OLD_DONE");
            } else {
              yield textDelta("NEW_TURN_OK");
            }
            yield { type: "result", is_error: false, usage: {} };
          })(),
        );
      });
      const first = (await (await post("media-replace", {
        tools: [bashTool],
        messages: [{ role: "user", content: "old" }],
      })).json()) as any;
      const call = first.choices[0].message.tool_calls[0];
      const firstResumePromise = post("media-replace", {
        tools: [bashTool],
        messages: [
          { role: "user", content: "old" },
          { role: "assistant", content: null, tool_calls: [call] },
          { role: "tool", tool_call_id: call.id, content: "ok" },
        ],
      });
      await startedBarrier;
      const replacement = await post("media-replace", {
        tools: [bashTool],
        messages: [{ role: "user", content: "completely fresh request" }],
      });
      releaseDrain();
      await firstResumePromise.catch(() => {});
      assert.equal(replacement.status, 200, "replacement request without claimed tool result must not get 409");
      const replacementJson = (await replacement.json()) as any;
      assert.match(String(replacementJson.choices[0].message.content), /NEW_TURN_OK/);
      assert.equal(queryStarts, 2, "replacement request started a new turn");
    }

    // Round 6 (Medium): Overlapping split resume where A is held at resize,
    // B resolves and claims continuation, and then A is released. A must
    // return 409 instead of re-emitting a stale __park__ advertising B.
    {
      const { setAsyncImageResizerForTest } = await import("../src/image-resize.ts");
      let enteredResize!: () => void;
      const resizeEntered = new Promise<void>((resolve) => {
        enteredResize = resolve;
      });
      let releaseResize!: () => void;
      const resizeBarrier = new Promise<void>((resolve) => {
        releaseResize = resolve;
      });
      let queryStarts = 0;
      const receivedByCall: Record<string, Array<Record<string, any>>> = {};
      proxy.setClaudeQueryStarter(async (params) => {
        queryStarts++;
        return mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-ab-overlap-sess" };
            const [resA, resB] = await Promise.all([
              callTool(params, "bash", { command: "a" }).then((r) => {
                receivedByCall.a = r.content;
                return r;
              }),
              callTool(params, "bash", { command: "b" }).then((r) => {
                receivedByCall.b = r.content;
                return r;
              }),
            ]);
            assert.ok(resA && resB);
            yield { type: "user", message: { role: "user", content: [] } };
            yield textDelta("SPLIT_DONE");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        );
      });
      setAsyncImageResizerForTest(async (data, mediaType) => {
        enteredResize();
        await resizeBarrier;
        return { data, mediaType };
      });
      try {
        const first = (await (await post("media-ab-overlap", {
          tools: [bashTool],
          messages: [{ role: "user", content: "both" }],
        })).json()) as any;
        const [callA, callB] = first.choices[0].message.tool_calls;
        const promiseA = post("media-ab-overlap", {
          tools: [bashTool],
          messages: [
            { role: "user", content: "both" },
            { role: "assistant", content: null, tool_calls: [callA, callB] },
            {
              role: "tool",
              tool_call_id: callA.id,
              content: [
                { type: "text", text: "img A" },
                { type: "file", uri: `data:image/png;base64,${png}`, mime: "image/png" },
              ],
            },
          ],
        });
        await resizeEntered;
        const promiseB = post("media-ab-overlap", {
          tools: [bashTool],
          messages: [
            { role: "user", content: "both" },
            { role: "assistant", content: null, tool_calls: [callA, callB] },
            { role: "tool", tool_call_id: callB.id, content: "text B" },
          ],
        });
        // Give B a tick to claim continuation and resolve its tool before releasing A.
        await new Promise((r) => setTimeout(r, 20));
        releaseResize();
        const [resA, resB] = await Promise.all([promiseA, promiseB]);
        assert.equal(resA.status, 409, "late split resume A returns 409 instead of stale __park__ for B");
        assert.equal(resB.status, 200, "completing split resume B returns 200");
        const jsonB = (await resB.json()) as any;
        assert.match(String(jsonB.choices[0].message.content), /SPLIT_DONE/);
        assert.equal(queryStarts, 1, "split overlap never spawns a second query");
        assert.equal(receivedByCall.b?.[0]?.text, "text B");
        assert.equal(receivedByCall.a?.[0]?.text, "img A");
      } finally {
        setAsyncImageResizerForTest(null);
      }
    }

    // Round 7 (High): With independent resize barriers for A and B, A finishing
    // while B (the continuation owner) is still resizing must NOT clear the
    // in-flight guard; a third request C carrying B's result plus new steering
    // must get 409 instead of stopping the active bridge.
    {
      const { setAsyncImageResizerForTest } = await import("../src/image-resize.ts");
      let enteredA!: () => void;
      const resizeEnteredA = new Promise<void>((resolve) => { enteredA = resolve; });
      let releaseA!: () => void;
      const resizeBarrierA = new Promise<void>((resolve) => { releaseA = resolve; });
      let enteredB!: () => void;
      const resizeEnteredB = new Promise<void>((resolve) => { enteredB = resolve; });
      let releaseB!: () => void;
      const resizeBarrierB = new Promise<void>((resolve) => { releaseB = resolve; });
      let queryStarts = 0;
      const receivedByCall: Record<string, Array<Record<string, any>>> = {};
      proxy.setClaudeQueryStarter(async (params) => {
        queryStarts++;
        return mockHandle(
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "media-abc-refcount-sess" };
            const [resA, resB] = await Promise.all([
              callTool(params, "bash", { command: "a" }).then((r) => {
                receivedByCall.a = r.content;
                return r;
              }),
              callTool(params, "bash", { command: "b" }).then((r) => {
                receivedByCall.b = r.content;
                return r;
              }),
            ]);
            assert.ok(resA && resB);
            yield { type: "user", message: { role: "user", content: [] } };
            yield textDelta("ABC_DONE");
            yield { type: "result", is_error: false, usage: {} };
          })(),
        );
      });
      setAsyncImageResizerForTest(async (data, mediaType) => {
        if (data === png) {
          enteredA();
          await resizeBarrierA;
        } else {
          enteredB();
          await resizeBarrierB;
        }
        return { data, mediaType };
      });
      try {
        const pngB = "iVBORw0KGgoAAAANSUhEUg==";
        const first = (await (await post("media-abc-refcount", {
          tools: [bashTool],
          messages: [{ role: "user", content: "both" }],
        })).json()) as any;
        const [callA, callB] = first.choices[0].message.tool_calls;
        const promiseA = post("media-abc-refcount", {
          tools: [bashTool],
          messages: [
            { role: "user", content: "both" },
            { role: "assistant", content: null, tool_calls: [callA, callB] },
            {
              role: "tool",
              tool_call_id: callA.id,
              content: [
                { type: "text", text: "img A" },
                { type: "file", uri: `data:image/png;base64,${png}`, mime: "image/png" },
              ],
            },
          ],
        });
        await resizeEnteredA;
        const promiseB = post("media-abc-refcount", {
          tools: [bashTool],
          messages: [
            { role: "user", content: "both" },
            { role: "assistant", content: null, tool_calls: [callA, callB] },
            {
              role: "tool",
              tool_call_id: callB.id,
              content: [
                { type: "text", text: "img B" },
                { type: "file", uri: `data:image/png;base64,${pngB}`, mime: "image/png" },
              ],
            },
          ],
        });
        await resizeEnteredB;
        // Finish A while B is still blocked on its own resize barrier.
        releaseA();
        const resA = await promiseA;
        assert.equal(resA.status, 409, "A finished after B claimed continuation -> 409");
        // Now C arrives carrying B's result plus new unforwarded steering.
        const resC = await post("media-abc-refcount", {
          tools: [bashTool],
          messages: [
            { role: "user", content: "both" },
            { role: "assistant", content: null, tool_calls: [callA, callB] },
            {
              role: "tool",
              tool_call_id: callB.id,
              content: [
                { type: "text", text: "img B" },
                { type: "file", uri: `data:image/png;base64,${pngB}`, mime: "image/png" },
              ],
            },
            { role: "user", content: "new steering while B still resizing" },
          ],
        });
        assert.equal(resC.status, 409, "C must get 409 while B is still resizing");
        releaseB();
        const resB = await promiseB;
        assert.equal(resB.status, 200, "B completes continuation cleanly");
        const jsonB = (await resB.json()) as any;
        assert.match(String(jsonB.choices[0].message.content), /ABC_DONE/);
        assert.equal(queryStarts, 1, "active bridge was never stopped");
        assert.equal(receivedByCall.a?.[0]?.text, "img A");
        assert.equal(receivedByCall.b?.[0]?.text, "img B");
      } finally {
        setAsyncImageResizerForTest(null);
      }
    }

    const plain = await run("media-none", "exit 0", []);
    assert.deepEqual(plain, [{ type: "text", text: "exit 0" }]);
  } finally {
    proxy.setClaudeQueryStarter(null);
    await proxy.stopProxy();
  }
  console.log("ok — tool media regression passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
