/**
 * Downscale oversized base64 PNG/JPEG images before forwarding to Claude.
 *
 * Claude 4.7+ supports up to 2,576px (4,784 visual tokens) per Anthropic's
 * vision docs, while older models cap at 1,568px. Because Claude bills vision
 * tokens by dimensions rather than PNG byte size, keeping the default cap at
 * 1,568px saves visual-token quota (override via OPENCODE_CLAUDE_MAX_IMAGE_EDGE);
 * PNG byte size can rise slightly due to anti-aliasing. A downscaled image is
 * accepted when it stays at or under MAX_RESIZED_RAW_BYTES (3.75 MB raw / ~5 MB
 * base64, a conservative threshold matching Bedrock's 5 MB limit; the Claude API
 * allows 10 MB base64) or when it shrinks the original. Checks dimensions in
 * pure JS first so images within the limit pay zero subprocess cost. Falls back
 * safely to the original bytes if Python/Pillow is unavailable, times out, or
 * produces an output that is both larger than MAX_RESIZED_RAW_BYTES and no
 * smaller than the original, and caches failures by hash so they are not retried.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export const DEFAULT_MAX_IMAGE_EDGE = 1568;
const RESIZE_CACHE_MAX = 64;
const RESIZE_TIMEOUT_MS = 5_000;
const MAX_RESIZED_RAW_BYTES = 3_750_000; // ~5 MB base64 (conservative threshold; Bedrock limit is 5 MB, Claude API is 10 MB)

const resizeCache = new Map<string, { data: string; mediaType: string }>();

export function maxImageEdge(): number {
  const raw = process.env.OPENCODE_CLAUDE_MAX_IMAGE_EDGE?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_IMAGE_EDGE;
}

export function imageDimensionsFromBuffer(
  buf: Buffer,
  mediaType: string,
): { width: number; height: number } | null {
  const mt = mediaType.toLowerCase();
  if (mt === "image/png" || (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50)) {
    if (
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a &&
      buf.toString("ascii", 12, 16) === "IHDR"
    ) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }
  if (mt === "image/jpeg" || mt === "image/jpg" || (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8)) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1]!;
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2 || offset + 2 + segLen > buf.length) return null;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += 2 + segLen;
    }
    return null;
  }
  return null;
}

const RESIZE_PY = [
  "import io, sys",
  "try:",
  "    from PIL import Image, ImageOps",
  "except ImportError:",
  "    sys.exit(3)",
  "max_edge = int(sys.argv[1])",
  "fmt = sys.argv[2]",
  "raw = sys.stdin.buffer.read()",
  "im = Image.open(io.BytesIO(raw))",
  "im = ImageOps.exif_transpose(im)",
  "w, h = im.size",
  "edge = max(w, h)",
  "if edge <= max_edge:",
  "    sys.exit(2)",
  "orig_mode = im.mode",
  "if orig_mode == 'P':",
  "    im = im.convert('RGBA' if 'transparency' in im.info else 'RGB')",
  "elif orig_mode == 'PA':",
  "    im = im.convert('RGBA')",
  "elif orig_mode == '1':",
  "    im = im.convert('L')",
  "scale = max_edge / float(edge)",
  "nw = max(1, int(round(w * scale)))",
  "nh = max(1, int(round(h * scale)))",
  "im = im.resize((nw, nh), Image.LANCZOS)",
  "out = io.BytesIO()",
  "if fmt == 'JPEG':",
  "    if im.mode not in ('RGB', 'L'):",
  "        im = im.convert('RGB')",
  "    im.save(out, format='JPEG', quality=85, optimize=True)",
  "else:",
  "    if orig_mode == 'P' and im.mode == 'RGB':",
  "        im = im.quantize(colors=256, dither=Image.Dither.NONE)",
  "    im.save(out, format='PNG', optimize=True)",
  "sys.stdout.buffer.write(out.getvalue())",
].join("\n");

let pythonAvailable: boolean | null = null;

function rememberCached(key: string, value: { data: string; mediaType: string }): void {
  resizeCache.delete(key);
  resizeCache.set(key, value);
  if (resizeCache.size > RESIZE_CACHE_MAX) {
    const oldest = resizeCache.keys().next().value;
    if (oldest !== undefined) resizeCache.delete(oldest);
  }
}

type ResizeCandidate = {
  key: string;
  buf: Buffer;
  fmt: "PNG" | "JPEG";
  mt: string;
  original: { data: string; mediaType: string };
};

function prepareResizeCandidate(
  data: string,
  mediaType: string,
  edgeLimit: number,
): { cached?: { data: string; mediaType: string }; candidate?: ResizeCandidate; original: { data: string; mediaType: string } } {
  const original = { data, mediaType };
  if (edgeLimit <= 0 || pythonAvailable === false) return { cached: original, original };
  const mt = mediaType.toLowerCase();
  if (mt !== "image/png" && mt !== "image/jpeg" && mt !== "image/jpg") return { cached: original, original };
  // Tiny payloads (including unit-test stubs) can never exceed edgeLimit meaningfully.
  if (data.length < 1024) return { cached: original, original };

  let buf: Buffer;
  try {
    buf = Buffer.from(data, "base64");
  } catch {
    return { cached: original, original };
  }
  const dims = imageDimensionsFromBuffer(buf, mt);
  if (!dims || Math.max(dims.width, dims.height) <= edgeLimit) return { cached: original, original };

  const key = `${edgeLimit}:${mt}:${createHash("sha256").update(buf).digest("hex")}`;
  const cached = resizeCache.get(key);
  if (cached) return { cached, original };

  const fmt = mt === "image/png" ? "PNG" : "JPEG";
  return { candidate: { key, buf, fmt, mt, original }, original };
}

function finalizeResizeResult(
  candidate: ResizeCandidate,
  status: number | null,
  stdout: Buffer,
  error?: NodeJS.ErrnoException,
): { data: string; mediaType: string } {
  const { key, buf, mt, original } = candidate;
  if (error) {
    if (error.code === "ENOENT") {
      pythonAvailable = false;
    } else {
      rememberCached(key, original);
    }
    return original;
  }
  if (status === 3) {
    // Pillow is not installed in the isolated Python environment.
    pythonAvailable = false;
    return original;
  }
  if (status !== 0 || stdout.length === 0) {
    rememberCached(key, original);
    return original;
  }
  pythonAvailable = true;
  if (stdout.length > MAX_RESIZED_RAW_BYTES && stdout.length >= buf.length) {
    rememberCached(key, original);
    return original;
  }
  const out = { data: stdout.toString("base64"), mediaType: mt === "image/jpg" ? "image/jpeg" : mt };
  rememberCached(key, out);
  return out;
}

export function maybeDownscaleBase64Image(
  data: string,
  mediaType: string,
  edgeLimit: number = maxImageEdge(),
): { data: string; mediaType: string } {
  const prep = prepareResizeCandidate(data, mediaType, edgeLimit);
  if (prep.cached || !prep.candidate) return prep.cached ?? prep.original;
  const { buf, fmt } = prep.candidate;
  const res = spawnSync("python3", ["-I", "-c", RESIZE_PY, String(edgeLimit), fmt], {
    input: buf,
    maxBuffer: 32 * 1024 * 1024,
    timeout: RESIZE_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "ignore"],
  });
  return finalizeResizeResult(
    prep.candidate,
    res.status,
    Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0),
    res.error as NodeJS.ErrnoException | undefined,
  );
}

/** Test hook matching proxy.ts's `setClaudeQueryStarter` pattern. */
type AsyncResizer = (
  data: string,
  mediaType: string,
  edgeLimit: number,
) => Promise<{ data: string; mediaType: string }>;
let asyncResizerOverride: AsyncResizer | null = null;

export function setAsyncImageResizerForTest(fn: AsyncResizer | null): void {
  asyncResizerOverride = fn;
}

/**
 * Non-blocking variant of `maybeDownscaleBase64Image` for proxy request paths
 * so resizing oversized images never blocks the event loop.
 */
export function maybeDownscaleBase64ImageAsync(
  data: string,
  mediaType: string,
  edgeLimit: number = maxImageEdge(),
): Promise<{ data: string; mediaType: string }> {
  if (asyncResizerOverride) return asyncResizerOverride(data, mediaType, edgeLimit);
  const prep = prepareResizeCandidate(data, mediaType, edgeLimit);
  if (prep.cached || !prep.candidate) return Promise.resolve(prep.cached ?? prep.original);
  const candidate = prep.candidate;
  const maxStdoutBytes = 32 * 1024 * 1024;
  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const finish = (status: number | null, error?: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(
        finalizeResizeResult(
          candidate,
          status,
          error ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes),
          error,
        ),
      );
    };
    const child = spawn("python3", ["-I", "-c", RESIZE_PY, String(edgeLimit), candidate.fmt], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      const err = new Error("image resize timed out") as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      finish(null, err);
    }, RESIZE_TIMEOUT_MS);
    timer.unref?.();

    child.on("error", (err) => finish(null, err as NodeJS.ErrnoException));
    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxStdoutBytes) {
        child.kill("SIGKILL");
        const err = new Error("image resize output exceeded maxBuffer") as NodeJS.ErrnoException;
        err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        finish(null, err);
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {
      // Child may exit early (e.g. exit 2/3) before consuming all input.
    });
    child.stdin.end(candidate.buf);
  });
}
