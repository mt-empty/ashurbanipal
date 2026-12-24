// Renders stage.js to an H.264 file: node render.mts out.mp4. With times after the name it saves
// those frames as pictures instead: node render.mts out 5 12.5. FFMPEG names an ffmpeg off the PATH.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chromium } from "@playwright/test";

const FPS = 60;
const [out = "showcase.mp4", ...times] = process.argv.slice(2);
const here = import.meta.dirname;
const TYPES: Record<string, string> = {
  html: "text/html",
  js: "text/javascript",
  json: "application/json",
  png: "image/png",
  svg: "image/svg+xml",
  ttf: "font/ttf",
};

// Each worker is a browser page holding 4K stills; 20 of them used up the memory of a 64 GB machine.
const WORKERS = 8;
// Keeps the file under the 10 MB that GitHub takes on a free plan.
const CRF = 27;

const browser = await chromium.launch();
/** Opens the stage in a page of its own, and returns the video's length and a way to draw a frame. */
async function openStage() {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error(e));
  await page.route("http://stage/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/icon.svg" ? `${here}/../../../docs/media/icon.svg` : here + path;
    await route.fulfill({ body: await readFile(file), contentType: TYPES[file.split(".").at(-1) ?? ""] });
  });
  await page.goto("http://stage/stage.html");
  const seconds = (await page.evaluate("window.ready")) as number;
  const frame = async (t: number) => Buffer.from((await page.evaluate(`frame(${t})`)) as string, "base64");
  return { seconds, frame };
}

if (times.length) {
  const { frame } = await openStage();
  for (const t of times) await writeFile(`${out}-${t.padStart(6, "0")}.jpg`, await frame(Number(t)));
} else {
  // Each worker draws and encodes its own run of frames; the runs are then joined without encoding again.
  const parts = await mkdtemp(`${tmpdir()}/showcase-`);
  const run = async (args: string, input?: (write: (picture: Buffer) => Promise<void>) => Promise<void>) => {
    const ffmpeg = spawn(process.env.FFMPEG ?? "ffmpeg", ["-loglevel", "error", "-y", ...args.split(" ")], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    const done = once(ffmpeg, "close");
    await input?.(async (picture) => {
      if (!ffmpeg.stdin.write(picture)) await once(ffmpeg.stdin, "drain");
    });
    ffmpeg.stdin.end();
    const [code] = await done;
    if (code !== 0) throw new Error(`ffmpeg ended with ${code}`);
  };
  const names = await Promise.all(
    Array.from({ length: WORKERS }, async (_, i) => {
      const { seconds, frame } = await openStage();
      const total = Math.round(seconds * FPS);
      const [from, to] = [i, i + 1].map((n) => Math.round((total * n) / WORKERS));
      const name = `${parts}/${i}.mp4`;
      // GitHub's player needs yuv420p.
      await run(
        `-f image2pipe -c:v mjpeg -framerate ${FPS} -i - -vf scale=in_color_matrix=bt601:in_range=pc:out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int+full_chroma_inp+bicubic -colorspace bt709 -color_primaries bt709 -color_trc bt709 -c:v libx264 -threads 2 -preset slow -crf ${CRF} -pix_fmt yuv420p -an ${name}`,
        async (write) => {
          for (let n = from; n < to; n++) await write(await frame(n / FPS));
        },
      );
      return name;
    }),
  );
  await writeFile(`${parts}/list.txt`, names.map((name) => `file '${name}'\n`).join(""));
  // faststart lets the player begin before the whole file is there.
  await run(`-f concat -safe 0 -i ${parts}/list.txt -c copy -movflags +faststart ${out}`);
  await rm(parts, { recursive: true });
}
await browser.close();
