// Draws any moment of the video on one canvas, from the stills capture.mts saved and the timeline in
// script.js. draw(t) depends on nothing but t, so a slow machine renders the same video.
import { writeScript } from "./script.js";

const W = 1920;
const H = 1080;
const PAGE_W = 1280;
const PAGE_H = 720;
// The browser window the viewer is shown in.
const WIN = { x: 160, y: 26, w: 1600, bar: 42, h: 900 };
const ACCENT = "#eebf72";
const TEXT = "#f4f1ea";
const MUTED = "#a19c91";

const ctx = document.getElementById("stage").getContext("2d");
let icon;
let stills;
let urls;
let backdrop;
let play;

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const smooth = (p) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);
const settle = (p) => 1 - (1 - p) ** 4;
/** How far t is from `from` to `to`, eased, 0 before and 1 after. */
const during = (t, from, to, ease = smooth) => ease(clamp((t - from) / (to - from)));
const mix = (a, b, p) => a + (b - a) * p;
/** In at `from`, out at `to`. */
const visible = (t, from, to, fade = 0.35) => during(t, from, from + fade, settle) * (1 - during(t, to - fade, to));

/** Where a track of `at`/`move` entries is at t: it rests at each entry from `at`, and gets there in the `move` seconds before. */
function along(track, t) {
  const at = { ...track[0] };
  for (const next of track.slice(1)) {
    const p = during(t, next.at - next.move, next.at);
    if (p === 0) break;
    for (const key of ["x", "y", "z"]) if (key in next) at[key] = mix(at[key], next[key], p);
  }
  return at;
}

// All the stills of the video at once are more than a machine's memory; a moment needs two.
const images = new Map();
async function imageOf(name) {
  if (!images.has(name)) {
    const blob = await (await fetch(`/.stills/${name}.png`)).blob();
    images.set(name, await createImageBitmap(blob));
    if (images.size > 5) {
      const [oldest] = images.keys();
      images.get(oldest).close();
      images.delete(oldest);
    }
  }
  const image = images.get(name);
  images.delete(name);
  images.set(name, image);
  return image;
}
/** A view's address as the video shows it: the services' made-up host names, unescaped as browsers show it. */
function addressOf(still) {
  const { port, pathname, hash } = new URL(urls[still]);
  const service = port === "4331" ? "inventory" : "orders";
  return `${service}.dev.example.com${pathname}${decodeURIComponent(hash.replaceAll("+", " ")).replace(/\s+/g, " ")}`;
}
/** `string` cut to `width` in the font that is set, with an ellipsis. */
function fitted(string, width) {
  if (ctx.measureText(string).width <= width) return string;
  let n = string.length;
  while (ctx.measureText(`${string.slice(0, n)}…`).width > width) n--;
  return `${string.slice(0, n)}…`;
}

/** The stills to draw at t: the one showing, and the one it fades in over. */
function stillsAt(t) {
  const { shots } = play;
  let at = 0;
  while (at + 1 < shots.length && shots[at + 1].at <= t) at++;
  const over = shots[at].fade ? clamp((t - shots[at].at) / shots[at].fade) : 1;
  return { over, top: shots[at].still, under: over < 1 && at > 0 ? shots[at - 1].still : undefined };
}

// ---- drawing ----

function makeBackdrop() {
  const canvas = new OffscreenCanvas(W, H);
  const c = canvas.getContext("2d");
  c.fillStyle = "#0c0b0a";
  c.fillRect(0, 0, W, H);
  const glow = c.createRadialGradient(W / 2, H * 1.05, 0, W / 2, H * 1.05, 1300);
  glow.addColorStop(0, "#4a371c");
  glow.addColorStop(0.5, "#1c1610");
  glow.addColorStop(1, "#0c0b0a00");
  c.fillStyle = glow;
  c.fillRect(0, 0, W, H);
  // Fixed noise, or the encoder turns the gradient into bands.
  const pixels = c.getImageData(0, 0, W, H);
  let seed = 7;
  for (let i = 0; i < pixels.data.length; i += 4) {
    seed = (seed * 16807) % 2147483647;
    const n = (seed % 5) - 2;
    for (let k = 0; k < 3; k++) pixels.data[i + k] += n;
  }
  c.putImageData(pixels, 0, 0);
  return canvas;
}

function text(string, x, y, { size, weight = 500, color = TEXT, family = "Inter", align = "center", spacing = 0 }) {
  ctx.font = `${weight} ${size}px ${family}`;
  ctx.letterSpacing = `${spacing}px`;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(string, x, y);
}

function withAlpha(alpha, body) {
  if (alpha <= 0) return;
  ctx.save();
  ctx.globalAlpha *= alpha;
  body();
  ctx.restore();
}

/** Lines of a full-screen card, each rising in at its own time; they leave together. */
function drawCard(t, card) {
  const out = 1 - during(t, card.to - 0.5, card.to);
  if (t < card.from || out <= 0) return;
  for (const { at, y, icon: withIcon, string, ...options } of card.lines) {
    const p = during(t, card.from + at, card.from + at + 0.8, settle);
    withAlpha(p * out, () => {
      const top = y + 26 * (1 - p) - 30 * (1 - out);
      if (withIcon) ctx.drawImage(icon, W / 2 - 142, top - 27, 52, 52);
      text(string, withIcon ? W / 2 - 74 : W / 2, top, { ...options, align: withIcon ? "left" : "center" });
    });
  }
}

function drawPage(t, pictures) {
  const { over, top, under } = stillsAt(t);
  if (under) ctx.drawImage(pictures[under], 0, 0, PAGE_W, PAGE_H);
  withAlpha(over, () => ctx.drawImage(pictures[top], 0, 0, PAGE_W, PAGE_H));
}

function drawRings(t, zoom) {
  for (const { at, to = play.end, box: b } of play.rings) {
    const p = during(t, at, at + 0.35, settle);
    withAlpha(p * (1 - during(t, to, to + 0.25)), () => {
      const grow = (8 + 16 * (1 - p)) / zoom;
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 5 / zoom;
      ctx.shadowColor = ACCENT;
      ctx.shadowBlur = 26;
      ctx.beginPath();
      ctx.roundRect(b.x - grow, b.y - grow, b.width + 2 * grow, b.height + 2 * grow, 14 / zoom);
      ctx.stroke();
    });
  }
}

function drawPointer(t) {
  const spot = along(play.pointer, t);
  const { scale, left, top } = cameraAt(t);
  const x = left + spot.x * scale;
  const y = top + spot.y * scale;
  let press = 0;
  for (const click of play.clicks) {
    press = Math.max(press, during(t, click - 0.12, click) * (1 - during(t, click, click + 0.2)));
    const p = clamp((t - click) / 0.6);
    if (p > 0 && p < 1)
      withAlpha((1 - p) * 0.9, () => {
        ctx.strokeStyle = ACCENT;
        ctx.lineWidth = 5 * (1 - p) + 1;
        ctx.beginPath();
        ctx.arc(x, y, 12 + 56 * settle(p), 0, 7);
        ctx.stroke();
      });
  }
  for (const { from, to } of play.drags)
    press = Math.max(press, during(t, from - 0.15, from) * (1 - during(t, to, to + 0.2)));
  const hidden = Math.max(
    0,
    ...play.away.map(({ from, to }) => during(t, from, from + 0.3) * (1 - during(t, to, to + 0.3))),
  );
  withAlpha(1 - hidden, () => {
    withAlpha(press * 0.35, () => {
      ctx.fillStyle = ACCENT;
      ctx.beginPath();
      ctx.arc(x, y, 26, 0, 7);
      ctx.fill();
    });
    ctx.translate(x, y);
    const size = 2.3 * (1 - 0.14 * press);
    ctx.scale(size, size);
    ctx.shadowColor = "#000a";
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 5;
    const arrow = new Path2D("M0 0V17.2L4.3 13.2L7 19.6L10 18.3L7.3 12.1H13Z");
    ctx.fillStyle = "#fff";
    ctx.fill(arrow);
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = "#111";
    ctx.lineWidth = 1.1;
    ctx.lineJoin = "round";
    ctx.stroke(arrow);
  });
}

function drawAddress(t) {
  const { selected, to } = play.share;
  const chosen = during(t, selected, selected + 0.15) * (1 - during(t, to, to + 0.2));
  const y = WIN.y + WIN.bar / 2;
  ctx.font = "500 19px Inter";
  ctx.letterSpacing = "0px";
  const address = fitted(addressOf(stillsAt(t).top), 1080);
  const width = ctx.measureText(address).width;
  withAlpha(chosen, () => {
    ctx.fillStyle = "#6b4d1c";
    ctx.beginPath();
    ctx.roundRect(W / 2 - width / 2 - 8, y - 14, width + 16, 28, 5);
    ctx.fill();
  });
  text(address, W / 2, y + 1, { size: 19, color: chosen > 0.5 ? TEXT : MUTED });
}

/** A card with a shadow, and the thin edge the window has. */
function drawCardBox(x, y, w, h, fill) {
  ctx.save();
  ctx.shadowColor = "#000d";
  ctx.shadowBlur = 70;
  ctx.shadowOffsetY = 24;
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 14);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = "#ffffff26";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 14);
  ctx.stroke();
}

/** Dims the window behind what is drawn over it. */
function dimWindow(alpha) {
  withAlpha(alpha, () => {
    ctx.fillStyle = "#0a0908cc";
    ctx.beginPath();
    ctx.roundRect(WIN.x, WIN.y, WIN.w, WIN.bar + WIN.h, 14);
    ctx.fill();
  });
}

function drawChat(y, height) {
  drawCardBox(460, y, 1000, height, "#1d1c1b");
  text("# bugs", 500, y + 44, { size: 26, weight: 600, align: "left", color: MUTED });
  ctx.fillStyle = "#ffffff1a";
  ctx.fillRect(460, y + 76, 1000, 1);
}

function drawSender(y, who, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(500, y, 60, 60, 12);
  ctx.fill();
  text(who[0], 530, y + 32, { size: 30, weight: 600, color: "#1d1c1b" });
  text(who, 584, y + 14, { size: 26, weight: 600, align: "left" });
}

/** The link to a still's view, on two lines so that the filter shows. */
function drawLink(still, y) {
  const address = addressOf(still);
  const at = address.indexOf("&");
  [address.slice(0, at), address.slice(at)].forEach((part, i) => {
    ctx.font = "500 27px Inter";
    ctx.letterSpacing = "0px";
    const line = fitted(part, 820);
    text(line, 584, y + i * 40, { size: 27, align: "left", color: "#7db4ff" });
    ctx.fillRect(584, y + i * 40 + 16, ctx.measureText(line).width, 1.5);
  });
}

/** The message the video starts from, in a chat whose top is at `y`. */
function drawReport(y) {
  drawSender(y + 116, "QA", "#8fb7e8");
  text("I paid for a test order in dev, but it never ships.", 584, y + 176, { size: 30, align: "left" });
  text("Here is the payment:", 584, y + 218, { size: 30, align: "left" });
  drawLink("found", y + 268);
}

/** The bug report, before the window its link opens. */
function drawOpeningReport(t) {
  const { from, to } = play.report;
  const leave = during(t, to, to + 0.4);
  const rise = during(t, from, from + 0.6, settle);
  withAlpha(rise * (1 - leave), () => {
    ctx.translate(0, 60 * (1 - rise) - 30 * leave);
    drawChat(340, 360);
    drawReport(340);
  });
}

/** Over the window: the copy keys, the chat the link goes to, and the same view in two browsers. */
function drawShare(t, pictures) {
  const { copied, chat, pasted, opened, to } = play.share;
  withAlpha(visible(t, copied, chat + 0.2, 0.2), () => {
    ["Ctrl", "C"].forEach((key, i) => {
      const [x, w] = i ? [968, 64] : [860, 98];
      drawCardBox(x, 92, w, 60, "#2b2926");
      text(key, x + w / 2, 123, { size: 28, weight: 600 });
    });
  });
  dimWindow(visible(t, chat, to + 0.3, 0.3));
  const rise = during(t, chat, chat + 0.6, settle);
  withAlpha(rise * (1 - during(t, opened, opened + 0.3)), () => {
    ctx.translate(0, 60 * (1 - rise));
    drawChat(180, 660);
    drawReport(180);
    withAlpha(during(t, pasted, pasted + 0.45, settle), () => {
      drawSender(556, "You", ACCENT);
      text("Found it: new orders go to Lille, which is closed.", 584, 616, { size: 30, align: "left" });
      text("11 shipments are stuck. Here they are:", 584, 658, { size: 30, align: "left" });
      drawLink("why", 708);
    });
  });
  withAlpha(during(t, opened, opened + 0.4) * (1 - during(t, to, to + 0.3)), () => {
    ctx.drawImage(backdrop, 0, 0);
    [
      { who: "You", still: "why", x: 60 },
      { who: "Your teammate", still: "shared", x: 975 },
    ].forEach(({ who, still, x }, i) => {
      const p = during(t, opened + 0.15 + i * 0.35, opened + 0.85 + i * 0.35, settle);
      withAlpha(p, () => {
        ctx.translate(0, 50 * (1 - p));
        const [w, h, y] = [885, 580, 230];
        text(who, x + w / 2, y - 40, { size: 36, weight: 600, color: ACCENT });
        drawCardBox(x, y, w, h + 34, "#1d1c1b");
        ctx.font = "500 16px Inter";
        text(fitted(addressOf(still), w - 60), x + w / 2, y + 18, { size: 16, color: MUTED });
        ctx.beginPath();
        ctx.roundRect(x, y + 34, w, h, [0, 0, 14, 14]);
        ctx.clip();
        // The grid only, beside the table list: a still has three pixels to one of the page.
        ctx.drawImage(pictures[still], 238 * 3, 40 * 3, 1020 * 3, ((1020 * h) / w) * 3, x, y + 34, w, h);
      });
    });
  });
}

/** Where the camera puts the page in the video: its corner in the window, and its scale. */
function cameraAt(t) {
  const { x, y, z } = along(play.camera, t);
  const scale = (WIN.w / PAGE_W) * z;
  // The page always fills the window.
  const left = clamp(WIN.w / 2 - x * scale, WIN.w - PAGE_W * scale, 0);
  const up = clamp(WIN.h / 2 - y * scale, WIN.h - PAGE_H * scale, 0);
  return { scale, left: WIN.x + left, top: WIN.y + WIN.bar + up };
}

function drawWindow(t, pictures, leave) {
  const { from } = play.window;
  const enter = during(t, from, from + 0.9, settle);
  withAlpha(enter * (1 - leave), () => {
    ctx.translate(0, 70 * (1 - enter) - 30 * leave);
    ctx.save();
    ctx.shadowColor = "#000c";
    ctx.shadowBlur = 70;
    ctx.shadowOffsetY = 24;
    ctx.fillStyle = "#1d1c1b";
    ctx.beginPath();
    ctx.roundRect(WIN.x, WIN.y, WIN.w, WIN.bar + WIN.h, 14);
    ctx.fill();
    ctx.restore();
    ["#ff5f57", "#febc2e", "#28c840"].forEach((color, i) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(WIN.x + 26 + i * 22, WIN.y + WIN.bar / 2, 6.5, 0, 7);
      ctx.fill();
    });
    drawAddress(t);

    const { scale, left, top } = cameraAt(t);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(WIN.x, WIN.y + WIN.bar, WIN.w, WIN.h, [0, 0, 14, 14]);
    ctx.clip();
    ctx.save();
    ctx.translate(left, top);
    ctx.scale(scale, scale);
    drawPage(t, pictures);
    drawRings(t, scale);
    ctx.restore();
    ctx.restore();
    ctx.strokeStyle = "#ffffff1f";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(WIN.x + 0.5, WIN.y + 0.5, WIN.w - 1, WIN.bar + WIN.h - 1, 14);
    ctx.stroke();
  });
  drawShare(t, pictures);
}

function drawCaptions(t) {
  const y = 1024;
  for (const c of play.captions) {
    const shown = visible(t, c.from, c.to);
    if (shown <= 0) continue;
    if (c.text)
      withAlpha(shown, () =>
        text(c.text, W / 2, y + 16 * (1 - during(t, c.from, c.from + 0.5, settle)), {
          size: 46,
          weight: 600,
          spacing: -0.8,
        }),
      );
    else drawSpelled(t, c, y, 1 - during(t, c.to - 0.35, c.to));
  }
}

/** A caption that grows word by word, with arrows between the words. */
function drawSpelled(t, { from, words, step }, y, alpha) {
  const font = { size: 44, weight: 600, family: "JetBrains Mono", align: "left" };
  ctx.font = `${font.weight} ${font.size}px ${font.family}`;
  ctx.letterSpacing = "0px";
  const parts = words.flatMap((word, i) =>
    (i ? [{ s: " → ", i, color: MUTED }] : []).concat({ s: word, i, color: ACCENT }),
  );
  const widths = parts.map((p) => ctx.measureText(p.s).width);
  let x = (W - widths.reduce((sum, w) => sum + w, 0)) / 2;
  parts.forEach(({ s, i, color }, n) => {
    withAlpha(alpha * during(t, from + i * step, from + i * step + 0.35, settle), () =>
      text(s, x, y, { ...font, color }),
    );
    x += widths[n];
  });
}

/** Draws the video's frame at t seconds. */
async function draw(t) {
  const pictures = {};
  const inWindow = t >= play.window.from && t < play.window.to;
  if (inWindow) {
    const { top, under } = stillsAt(t);
    const sharing = t >= play.share.opened && t < play.share.to + 0.3;
    for (const name of [under, top, ...(sharing ? ["why", "shared"] : [])])
      if (name) pictures[name] = await imageOf(name);
  }
  ctx.reset();
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(backdrop, 0, 0);
  for (const card of play.cards) drawCard(t, card);
  const leave = during(t, play.window.to - 0.5, play.window.to);
  if (inWindow) drawWindow(t, pictures, leave);
  drawOpeningReport(t);
  if (t >= play.report.from) withAlpha(1 - leave, () => drawPointer(t));
  drawCaptions(t);
  withAlpha(Math.max(1 - during(t, 0, 0.3), during(t, play.end - 0.6, play.end)), () => {
    ctx.fillStyle = "#0c0b0a";
    ctx.fillRect(0, 0, W, H);
  });
}

window.ready = (async () => {
  ({ stills, urls } = await (await fetch("/.stills/stills.json")).json());
  await Promise.all(
    ["500 20px Inter", "600 20px Inter", '600 20px "JetBrains Mono"'].map((f) => document.fonts.load(f)),
  );
  icon = new Image();
  icon.src = "/icon.svg";
  await icon.decode();
  backdrop = makeBackdrop();
  play = writeScript(stills);
  return play.end;
})();
window.frame = async (t) => {
  await draw(t);
  return document.getElementById("stage").toDataURL("image/jpeg", 0.96).slice(23);
};
