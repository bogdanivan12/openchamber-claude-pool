/**
 * Regression tests for:
 * 1. Exact media path-labelled promoted tool-media messages (including names
 *    with spaces) must not count as real user turns, steer the running turn,
 *    or cause false "diverged" history rebuilds.
 * 2. Short user replies with an image (H1), exact non-media paths (H1), and
 *    text-free user images after another user/media message (H2) stay real.
 * 3. OpenCode 2.x promoted tool media combined with `<system-update>` text
 *    (M1) stays synthetic for fingerprinting/steering and keeps the update text.
 * 4. Rebuilt tool steps (answeredToolStepPrompt) cap replayed base64 images
 *    (M2): always keep the newest when maxCount > 0, never let an older tiny
 *    image outlive a newer oversized image, and handle 0 count vs 0 bytes.
 * 5. Oversized PNGs/JPEGs (>1568px) are downscaled before relay when Pillow is
 *    available (L2 palette P mode, L3 EXIF orientation), small PNGs pass
 *    through untouched, and corrupt PNGs are cached so they are not retried.
 *
 * Run: bun plugin/test/image-history-regression.ts
 */
import { spawnSync } from "node:child_process";
import { assert } from "./helpers.ts";

const stubPng = "iVBORw0KGgo=";

function makePngBase64(width: number, height: number): string | null {
  const py = [
    "import io, sys, base64",
    "from PIL import Image",
    "w, h = int(sys.argv[1]), int(sys.argv[2])",
    "im = Image.new('RGB', (w, h), (120, 160, 200))",
    "px = im.load()",
    "for x in range(0, w, 16):",
    "  for y in range(h): px[x, y] = (30, 60, 120)",
    "buf = io.BytesIO()",
    "im.save(buf, format='PNG')",
    "sys.stdout.write(base64.b64encode(buf.getvalue()).decode())",
  ].join("\n");
  const res = spawnSync("python3", ["-I", "-c", py, String(width), String(height)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return null;
  return res.stdout.trim();
}

function makePalettePngBase64(width: number, height: number): string | null {
  const py = [
    "import io, sys, base64",
    "from PIL import Image, ImageDraw",
    "w, h = int(sys.argv[1]), int(sys.argv[2])",
    "im = Image.new('RGB', (w, h), (255, 255, 255))",
    "draw = ImageDraw.Draw(im)",
    "for x in range(0, w, 24):",
    "  draw.line([(x, 0), (x, h)], fill=(0, 0, 0), width=2)",
    "for y in range(0, h, 24):",
    "  draw.line([(0, y), (w, y)], fill=(80, 80, 80), width=1)",
    "im = im.convert('P', palette=Image.ADAPTIVE, colors=16)",
    "buf = io.BytesIO()",
    "im.save(buf, format='PNG')",
    "sys.stdout.write(base64.b64encode(buf.getvalue()).decode())",
  ].join("\n");
  const res = spawnSync("python3", ["-I", "-c", py, String(width), String(height)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return null;
  return res.stdout.trim();
}

function makeExifRotatedJpegBase64(width: number, height: number): string | null {
  const py = [
    "import io, sys, base64",
    "from PIL import Image",
    "w, h = int(sys.argv[1]), int(sys.argv[2])",
    "im = Image.new('RGB', (w, h), (100, 140, 200))",
    "exif = im.getexif()",
    "exif[274] = 6", // Orientation: Rotate 90 CW
    "buf = io.BytesIO()",
    "im.save(buf, format='JPEG', quality=95, exif=exif)",
    "sys.stdout.write(base64.b64encode(buf.getvalue()).decode())",
  ].join("\n");
  const res = spawnSync("python3", ["-I", "-c", py, String(width), String(height)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return null;
  return res.stdout.trim();
}

function countPngGreyLevels(b64: string): number {
  const py = [
    "import io, sys, base64",
    "from PIL import Image",
    "im = Image.open(io.BytesIO(base64.b64decode(sys.stdin.read()))).convert('L')",
    "sys.stdout.write(str(len(im.getcolors(maxcolors=256) or [])))",
  ].join("\n");
  const res = spawnSync("python3", ["-I", "-c", py], {
    input: b64,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return res.status === 0 ? Number(res.stdout.trim()) : 0;
}

function makeCorruptLargePngBase64(width: number, height: number): string {
  // Valid PNG signature + IHDR claiming large dimensions, followed by garbage.
  const buf = Buffer.alloc(1024, 0xaa);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString("base64");
}

async function main() {
  const {
    isSyntheticToolMediaAt,
    userHistoryFingerprints,
    collectSteering,
    latestUserPrompt,
    answeredToolStepPrompt,
  } = await import("../src/prompt.ts");
  const { imageDimensionsFromBuffer, maybeDownscaleBase64Image, maybeDownscaleBase64ImageAsync } =
    await import("../src/image-resize.ts");

  // 1. Exact path-labelled promoted tool media (including filename with spaces, L4)
  //    stays synthetic; a chained textless image after another user message stays real (H2).
  const messages = [
    { role: "user", content: "Review the M6e screenshots" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: ".agent-workspace/m6-final/90-groups-list-1280.png" }) },
        },
        {
          id: "call_2",
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: "Screenshot 2026-12-23 at 10.png" }) },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "Image read successfully: .agent-workspace/m6-final/90-groups-list-1280.png [image/png]" },
    { role: "tool", tool_call_id: "call_2", content: "Image read successfully: Screenshot 2026-12-23 at 10.png [image/png]" },
    {
      role: "user",
      content: [
        { type: "text", text: ".agent-workspace/m6-final/90-groups-list-1280.png" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Screenshot 2026-12-23 at 10.png" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } },
      ],
    },
  ];

  assert.equal(isSyntheticToolMediaAt(messages, 4), true, "exact path-labelled promoted image #1");
  assert.equal(isSyntheticToolMediaAt(messages, 5), true, "exact spaced filename promoted image #2 (L4)");
  assert.equal(userHistoryFingerprints(messages).length, 1, "only the real user turn counts");
  assert.deepEqual(collectSteering(messages), [], "promoted images never become user steering");
  assert.equal(latestUserPrompt(messages), "Review the M6e screenshots", "prompt stays real user request");

  // 2. H1: short replies or non-media paths with an image stay real user turns
  const h1Base = [
    { role: "user", content: "Fix the header" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_h1",
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: "src/fix-header.ts" }) },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_h1",
      content: "The build is broken; stop here and use option B. ok",
    },
  ];
  for (const reply of ["ok", "stop", "fix", "B", "header", "src/fix-header.ts", "Fix this"]) {
    const history = [
      ...h1Base,
      {
        role: "user",
        content: [
          { type: "text", text: reply },
          { type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } },
        ],
      },
    ];
    assert.equal(isSyntheticToolMediaAt(history, 3), false, `H1: "${reply}" + image stays real`);
    assert.equal(userHistoryFingerprints(history).length, 2, `H1: "${reply}" increments fingerprint`);
    assert.equal(collectSteering(history).length, 2, `H1: "${reply}" reaches steering`);
  }

  // 3. H2: text-free image after promoted media or real user image stays real
  const h2AfterPromoted = [
    ...h1Base,
    {
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } }],
    },
    {
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } }],
    },
  ];
  assert.equal(isSyntheticToolMediaAt(h2AfterPromoted, 3), true, "first textless image right after tool is synthetic");
  assert.equal(isSyntheticToolMediaAt(h2AfterPromoted, 4), false, "H2: second textless image belongs to user");
  assert.equal(collectSteering(h2AfterPromoted).length, 1, "H2: second textless image reaches steering");

  const h2AfterReal = [
    ...h1Base,
    {
      role: "user",
      content: [
        { type: "text", text: "Compare this against the mockup" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } },
      ],
    },
    {
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } }],
    },
  ];
  assert.equal(isSyntheticToolMediaAt(h2AfterReal, 3), false, "real user image stays real");
  assert.equal(isSyntheticToolMediaAt(h2AfterReal, 4), false, "H2: textless image after real user image stays real");

  // 4. M1: OpenCode 2.x [image, "<system-update>...</system-update>"] right after tool stays synthetic
  const m1History = [
    { role: "user", content: "Inspect the screen" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_m1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "a.png" }) } }],
    },
    { role: "tool", tool_call_id: "call_m1", content: "Image read successfully: a.png [image/png]" },
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/png;base64,${stubPng}` } },
        { type: "text", text: "<system-update>cwd=/work</system-update>" },
      ],
    },
  ];
  assert.equal(isSyntheticToolMediaAt(m1History, 3), true, "M1: tool media + system-update is synthetic");
  assert.equal(userHistoryFingerprints(m1History).length, 1, "M1: does not add user fingerprint");
  assert.deepEqual(collectSteering(m1History), [], "M1: does not create user steering");

  // 5. M2: capReplayImages count, single oversized, mixed sizes, and 0 count vs 0 bytes
  const prevCount = process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
  const prevBytes = process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES;
  const restoreEnv = () => {
    if (prevCount === undefined) delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
    else process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = prevCount;
    if (prevBytes === undefined) delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES;
    else process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES = prevBytes;
  };
  try {
    delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
    delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES;

    const manyCalls = Array.from({ length: 7 }, (_, i) => ({
      id: `call_img_${i}`,
      type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: `shot-${i}.png` }) },
    }));
    const manyTools = manyCalls.map((c, i) => ({
      role: "tool",
      tool_call_id: c.id,
      content: [
        { type: "text", text: `Image read successfully: shot-${i}.png [image/png]` },
        { type: "file", uri: `data:image/png;base64,${stubPng}`, mime: "image/png" },
      ],
    }));
    const replay = answeredToolStepPrompt(
      [
        { role: "user", content: "Inspect all" },
        { role: "assistant", content: null, tool_calls: manyCalls },
        ...manyTools,
      ],
      1,
    );
    const contentBlocks = Array.isArray(replay.message.content) ? replay.message.content : [];
    assert.equal(contentBlocks.filter((b: any) => b.type === "image").length, 4, "keeps at most 4 newest images");
    assert.equal(
      contentBlocks.filter((b: any) => b.type === "text" && b.text.includes("image omitted from rebuilt tool step")).length,
      3,
      "replaces 3 older images with placeholder notes",
    );

    // M2: single oversized image is kept when maxCount > 0
    process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES = "100";
    const bigB64 = Buffer.alloc(200, 0).toString("base64");
    const singleBig = answeredToolStepPrompt(
      [
        { role: "user", content: "Check" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
        {
          role: "tool",
          tool_call_id: "c1",
          content: [{ type: "file", uri: `data:image/png;base64,${bigB64}`, mime: "image/png" }],
        },
      ],
      1,
    );
    assert.equal(
      (singleBig.message.content as any[]).filter((b) => b.type === "image").length,
      1,
      "M2: keeps newest single oversized image when maxCount > 0",
    );

    // M2: older small images must NOT outlive a newer oversized image
    const smallB64 = Buffer.alloc(20, 0).toString("base64");
    const mixed = answeredToolStepPrompt(
      [
        { role: "user", content: "Check" },
        {
          role: "assistant",
          content: null,
          tool_calls: [0, 1, 2].map((i) => ({ id: `m_${i}`, type: "function", function: { name: "read", arguments: "{}" } })),
        },
        { role: "tool", tool_call_id: "m_0", content: [{ type: "file", uri: `data:image/png;base64,${smallB64}`, mime: "image/png" }] },
        { role: "tool", tool_call_id: "m_1", content: [{ type: "file", uri: `data:image/png;base64,${smallB64}`, mime: "image/png" }] },
        { role: "tool", tool_call_id: "m_2", content: [{ type: "file", uri: `data:image/png;base64,${bigB64}`, mime: "image/png" }] },
      ],
      1,
    );
    const mixedImages = (mixed.message.content as any[]).filter((b) => b.type === "image");
    assert.equal(mixedImages.length, 1, "M2: stops at first older image exceeding byte budget");
    assert.equal(mixedImages[0].source.data, bigB64, "M2: kept image is the newest one");

    // M2: maxCount=0 omits all images; maxBytes=0 means unlimited bytes
    process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = "0";
    process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES = "0";
    const zeroCount = answeredToolStepPrompt(
      [
        { role: "user", content: "Check" },
        { role: "assistant", content: null, tool_calls: [{ id: "z1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "z1", content: [{ type: "file", uri: `data:image/png;base64,${smallB64}`, mime: "image/png" }] },
      ],
      1,
    );
    assert.equal((zeroCount.message.content as any[]).filter((b) => b.type === "image").length, 0, "M2: maxCount=0 omits all");

    process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = "5";
    process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES = "0";
    const unlimitedBytes = answeredToolStepPrompt(
      [
        { role: "user", content: "Check" },
        {
          role: "assistant",
          content: null,
          tool_calls: [0, 1, 2].map((i) => ({ id: `u_${i}`, type: "function", function: { name: "read", arguments: "{}" } })),
        },
        { role: "tool", tool_call_id: "u_0", content: [{ type: "file", uri: `data:image/png;base64,${bigB64}`, mime: "image/png" }] },
        { role: "tool", tool_call_id: "u_1", content: [{ type: "file", uri: `data:image/png;base64,${bigB64}`, mime: "image/png" }] },
        { role: "tool", tool_call_id: "u_2", content: [{ type: "file", uri: `data:image/png;base64,${bigB64}`, mime: "image/png" }] },
      ],
      1,
    );
    assert.equal((unlimitedBytes.message.content as any[]).filter((b) => b.type === "image").length, 3, "M2: maxBytes=0 is unlimited");

    // Invalid env value falls back to default (4)
    process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = "not-a-number";
    const fallback = answeredToolStepPrompt(
      [
        { role: "user", content: "Inspect all" },
        { role: "assistant", content: null, tool_calls: manyCalls },
        ...manyTools,
      ],
      1,
    );
    assert.equal((fallback.message.content as any[]).filter((b) => b.type === "image").length, 4, "M2: invalid maxCount falls back to default");
  } finally {
    restoreEnv();
  }

  // 6. Image downscaler (RGB, palette L2, EXIF L3, corrupt failure caching M5)
  const bigPng = makePngBase64(2400, 1800);
  if (bigPng) {
    const resized = maybeDownscaleBase64Image(bigPng, "image/png", 1568);
    const dims = imageDimensionsFromBuffer(Buffer.from(resized.data, "base64"), "image/png");
    assert.ok(dims, "resized image has valid PNG header");
    assert.ok(Math.max(dims!.width, dims!.height) <= 1568, `expected <=1568px, got ${dims!.width}x${dims!.height}`);
    assert.ok(resized.data.length < bigPng.length, "resized PNG is smaller");

    const smallPng = makePngBase64(800, 600)!;
    const untouched = maybeDownscaleBase64Image(smallPng, "image/png", 1568);
    assert.equal(untouched.data, smallPng, "small PNG passes through untouched");

    // L2: palette mode PNG converts to RGB/RGBA before Lanczos so antialiasing is preserved
    const palettePng = makePalettePngBase64(2000, 1200)!;
    const paletteResized = maybeDownscaleBase64Image(palettePng, "image/png", 1000);
    assert.ok(paletteResized.data !== palettePng, "palette PNG resized");
    assert.ok(
      countPngGreyLevels(paletteResized.data) > 4,
      "L2: palette PNG resize should produce anti-aliased grey levels, not nearest-neighbour",
    );

    // N2: oversized flat PNG whose resized output grows in bytes still resizes
    // to save visual tokens as long as it stays within the 3.75 MB raw (~5 MB
    // base64) threshold.
    const flatBigPy = [
      "import io, base64",
      "from PIL import Image, ImageDraw",
      "im = Image.new('RGB', (2000, 1200), (255, 255, 255))",
      "d = ImageDraw.Draw(im)",
      "for x in range(0, 2000, 23): d.line([(x, 0), (x, 1200)], fill=(0, 0, 0), width=2)",
      "for y in range(0, 1200, 23): d.line([(0, y), (2000, y)], fill=(80, 100, 120), width=2)",
      "buf = io.BytesIO()",
      "im.save(buf, format='PNG', optimize=True)",
      "print(base64.b64encode(buf.getvalue()).decode())",
    ].join("\n");
    const flatBigRes = spawnSync("python3", ["-I", "-c", flatBigPy], { encoding: "utf8" });
    if (flatBigRes.status === 0 && flatBigRes.stdout.trim()) {
      const flatBig = flatBigRes.stdout.trim();
      const flatResized = maybeDownscaleBase64Image(flatBig, "image/png", 1000);
      const flatDims = imageDimensionsFromBuffer(Buffer.from(flatResized.data, "base64"), "image/png");
      assert.ok(
        flatResized.data.length > flatBig.length,
        `N2: test PNG should grow in bytes when resized (orig=${flatBig.length}, resized=${flatResized.data.length})`,
      );
      assert.ok(flatDims && Math.max(flatDims.width, flatDims.height) <= 1000, "N2: flat oversized PNG still downscales for quota savings");
    }

    // L3: JPEG with EXIF Orientation=6 is transposed (portrait dimensions after resize)
    const rotatedJpeg = makeExifRotatedJpegBase64(2400, 1200)!;
    const rotatedResized = maybeDownscaleBase64Image(rotatedJpeg, "image/jpeg", 1568);
    const rotDims = imageDimensionsFromBuffer(Buffer.from(rotatedResized.data, "base64"), "image/jpeg");
    assert.ok(rotDims, "rotated JPEG has valid JPEG header");
    assert.ok(rotDims!.height > rotDims!.width, `L3: expected transposed portrait JPEG, got ${rotDims!.width}x${rotDims!.height}`);

    // M5: corrupt PNG returns original safely and caches the failure (second call is instant)
    const corrupt = makeCorruptLargePngBase64(2400, 1800);
    assert.equal(maybeDownscaleBase64Image(corrupt, "image/png", 1568).data, corrupt, "corrupt PNG returns original");
    const t0 = performance.now();
    assert.equal(maybeDownscaleBase64Image(corrupt, "image/png", 1568).data, corrupt, "cached corrupt PNG returns original");
    assert.ok(performance.now() - t0 < 20, "M5: cached corrupt PNG should not respawn Python");

    // Round 4: replay with maxCount=0 must discard images BEFORE resizing so
    // uncached oversized/corrupt images never spawn Python.
    const prevMax = process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
    try {
      process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = "0";
      const uncachedCorrupt = makeCorruptLargePngBase64(3200, 2400);
      const tStart = performance.now();
      const zeroReplay = answeredToolStepPrompt(
        [
          { role: "user", content: "Check" },
          { role: "assistant", content: null, tool_calls: [{ id: "d1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "d1", content: [{ type: "file", uri: `data:image/png;base64,${uncachedCorrupt}`, mime: "image/png" }] },
        ],
        1,
      );
      const elapsed = performance.now() - tStart;
      assert.equal((zeroReplay.message.content as any[]).filter((b) => b.type === "image").length, 0, "discarded replay image omitted");
      assert.ok(elapsed < 25, `expected zero subprocess cost when replay discards image, got ${elapsed.toFixed(1)}ms`);
    } finally {
      if (prevMax === undefined) delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
      else process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = prevMax;
    }

    // Round 5: post-resize replay byte cap re-checks final resized bytes so
    // PNGs that grow during resize still respect OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES,
    // while keeping user attachments outside the replay budget.
    if (flatBigRes.status === 0 && flatBigRes.stdout.trim()) {
      const flatBig = flatBigRes.stdout.trim();
      const { answeredToolStepPromptAsync } = await import("../src/prompt.ts");
      const prevMaxCount = process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
      const prevMaxBytes = process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES;
      const prevEdge = process.env.OPENCODE_CLAUDE_MAX_IMAGE_EDGE;
      try {
        process.env.OPENCODE_CLAUDE_MAX_IMAGE_EDGE = "1000";
        process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = "4";
        // Allow two *pre-resize* flatBig images, which exceeds the budget once
        // both grow during resize.
        process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES = String(flatBig.length * 2);
        const replayMsgs = [
          { role: "user", content: "Compare" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "r5_1", type: "function", function: { name: "read", arguments: "{}" } },
              { id: "r5_2", type: "function", function: { name: "read", arguments: "{}" } },
            ],
          },
          {
            role: "tool",
            tool_call_id: "r5_1",
            content: [{ type: "file", uri: `data:image/png;base64,${flatBig}`, mime: "image/png" }],
          },
          {
            role: "tool",
            tool_call_id: "r5_2",
            content: [{ type: "file", uri: `data:image/png;base64,${flatBig}`, mime: "image/png" }],
          },
          {
            role: "user",
            content: [
              { type: "text", text: "Here is my reference" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${flatBig}` } },
            ],
          },
        ];
        const syncPrompt = answeredToolStepPrompt(replayMsgs, 1);
        const asyncPrompt = await answeredToolStepPromptAsync(replayMsgs, 1);
        for (const [label, p] of [["sync", syncPrompt], ["async", asyncPrompt]] as const) {
          const blocks = p.message.content as any[];
          const closeIdx = blocks.findIndex(
            (b) => b.type === "text" && b.text.includes("</tool_results>"),
          );
          const replayImgs = blocks.slice(0, closeIdx).filter((b) => b.type === "image");
          const userImgs = blocks.slice(closeIdx + 1).filter((b) => b.type === "image");
          assert.equal(replayImgs.length, 1, `Round 5 (${label}): post-resize cap keeps only the newest image`);
          assert.equal(userImgs.length, 1, `Round 5 (${label}): user attachment stays outside replay budget`);
        }
      } finally {
        if (prevMaxCount === undefined) delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES;
        else process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGES = prevMaxCount;
        if (prevMaxBytes === undefined) delete process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES;
        else process.env.OPENCODE_CLAUDE_REPLAY_MAX_IMAGE_BYTES = prevMaxBytes;
        if (prevEdge === undefined) delete process.env.OPENCODE_CLAUDE_MAX_IMAGE_EDGE;
        else process.env.OPENCODE_CLAUDE_MAX_IMAGE_EDGE = prevEdge;
      }
    }

    // Async variant downscales oversized PNG without blocking the event loop
    const asyncBig = makePngBase64(2200, 1600)!;
    const asyncResized = await maybeDownscaleBase64ImageAsync(asyncBig, "image/png", 1568);
    const asyncDims = imageDimensionsFromBuffer(Buffer.from(asyncResized.data, "base64"), "image/png");
    assert.ok(asyncDims && Math.max(asyncDims.width, asyncDims.height) <= 1568, "async downscaler resizes oversized PNG");
  } else {
    console.warn("SKIP: Pillow unavailable — image resize checks did not run");
  }

  console.log("ok — image history & resize regression passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
