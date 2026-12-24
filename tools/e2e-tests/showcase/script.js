// The video's timeline: what shows, where the camera and pointer go, and what the captions say. Each
// step starts at the time the steps before it reached; `wait` is how long the viewer gets to read.

export function writeScript(stills) {
  let now = 0;
  const play = {
    shots: [],
    camera: [{ at: 0, x: 640, y: 360, z: 1 }],
    pointer: [{ at: 0, x: 760, y: 470 }],
    clicks: [],
    drags: [],
    away: [],
    rings: [],
    captions: [],
    cards: [],
    window: {},
    end: 0,
  };

  const box = (still, name) => stills[still][name];
  const middle = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });
  /** The box around two others. */
  const around = (a, b) => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
    height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y),
  });

  const wait = (seconds) => {
    now += seconds;
  };
  const show = (still, fade = 0.3) => play.shots.push({ at: now, still, fade });
  const hush = () => {
    const last = play.captions.at(-1);
    if (last) last.to ??= now + 0.1;
  };
  const say = (text) => {
    hush();
    play.captions.push({ from: now + 0.1, text });
  };
  const look = (x, y, z, move = 1.1) => play.camera.push({ at: now + move, move, x, y, z });
  /** Looks at the grid with its left edge, beside the table list, at the edge of the window. */
  const lookAtGrid = (y, z, move) => look(240 + 640 / z, y, z, move);
  const go = (spot, move = 0.9) => {
    now += move;
    play.pointer.push({ at: now, move, x: spot.x, y: spot.y });
  };
  /** Clicks where the pointer is, which brings up `still`. */
  const click = (still, fade = 0.25) => {
    wait(0.25);
    play.clicks.push(now);
    show(still, fade);
    wait(0.35);
  };
  const type = (name, key = 0.065) => {
    for (let n = 1; `${name}${n}` in stills; n++) {
      show(`${name}${n}`, 0.03);
      wait(key);
    }
  };
  const ring = (b) => play.rings.push({ at: now, box: b });
  const unring = () => {
    for (const r of play.rings) r.to ??= now;
  };
  const away = () => play.away.push({ from: now });
  const back = () => {
    play.away.at(-1).to = now;
  };

  // ---- title ----
  const title = { size: 66, weight: 600, spacing: -1.6 };
  const name = { icon: true, string: "Ashurbanipal", size: 34, weight: 600, spacing: -0.4 };
  play.cards.push({
    from: 0,
    to: 4.4,
    lines: [
      { at: 0.25, y: 333, ...name },
      { at: 0.25, y: 470, string: "Your service already has a database connection.", ...title },
      { at: 1.75, y: 575, string: "Open it in your browser.", ...title, color: "#eebf72" },
    ],
  });
  wait(4.3);

  // ---- the bug report ----
  play.window.from = now;
  play.shots.push({ at: 0, still: "payments" });
  away();
  wait(0.4);
  say("QA found a bug: a paid order never ships");
  play.report = { from: now + 0.3 };
  wait(4.4);
  play.report.to = now;
  back();

  // ---- find ----
  say("Find that payment: filter inside JSON, as in SQL");
  lookAtGrid(250, 1.33, 1.2);
  go({ x: 420, y: 80 }, 1.2);
  click("find0", 0.12);
  type("find");
  wait(0.35);
  show("found");
  wait(0.3);
  ring(box("found", "ref"));
  wait(2.1);
  unring();

  // ---- map ----
  say("How does a payment lead to a warehouse?");
  look(330, 200, 1.7, 1.3);
  go(middle(box("found", "diagram")), 1.4);
  show("found-hover", 0.12);
  wait(0.5);
  click("diagram1");
  look(560, 290, 1.2);
  wait(0.7);
  say("Slide out to see every table and foreign key");
  const slider = box("diagram1", "slider");
  const thumb = { x: slider.x + 8, y: slider.y + 13 };
  go(thumb, 1);
  wait(0.2);
  const from = now;
  for (const [i, n] of [2, 3, 4, 5].entries())
    play.shots.push({ at: from + 0.2 + i * 0.37, still: `diagram${n}`, fade: 0.22 });
  go({ x: slider.x + slider.width - 8, y: thumb.y }, 1.5);
  play.drags.push({ from, to: now });
  look(640, 360, 1);
  wait(2.7);
  say("Ask for the route between two tables");
  look(900, 240, 1.4);
  go(middle(box("whole", "routeButton")), 1.2);
  show("whole", 0.12);
  click("route0", 0.15);
  away();
  wait(0.2);
  type("route", 0.1);
  show("route", 0.03);
  wait(0.4);
  const route = ["payments", "orders", "shipments", "warehouses"];
  const path = middle(route.map((table) => box("route", table)).reduce(around));
  look(path.x, path.y, 2.35, 1.4);
  wait(1.3);
  hush();
  play.captions.push({ from: now, words: route, step: 0.55 });
  for (const table of route) {
    ring(box("route", table));
    wait(0.55);
  }
  wait(1.9);
  unring();

  // ---- follow ----
  say("Now walk that route, one click at a time");
  show("payment-hover", 0.4);
  lookAtGrid(200, 1.7, 1);
  play.pointer.push({ at: now + 0.1, move: 0.05, x: 560, y: 330 });
  wait(0.3);
  back();
  wait(0.5);
  go(middle(box("payment-hover", "orderId")));
  click("order");
  lookAtGrid(200, 1.7);
  wait(0.5);
  say("The order is paid, so payment works");
  ring(box("order", "status"));
  wait(2);
  unring();
  say("Open the row to see what points at it");
  lookAtGrid(200, 1.6);
  go(middle(box("order", "record")), 1);
  click("record");
  look(640, 360, 1.35);
  wait(1.2);
  const shipments = box("record", "shipmentsOf");
  go({ x: shipments.x + 70, y: shipments.y + 14 }, 0.8);
  show("record-hover", 0.12);
  wait(0.25);
  click("shipment");
  lookAtGrid(200, 1.7);
  wait(0.4);
  say("But its shipment is stuck on held");
  ring(box("shipment", "status"));
  wait(2);
  unring();

  // ---- count ----
  say("Is it the only one?");
  show("shipments", 0.4);
  lookAtGrid(260, 1.42);
  wait(0.7);
  go(middle(box("shipments", "values")), 1);
  click("values");
  wait(0.3);
  say("Count the values in a column, then click one");
  go(middle(box("values", "count")), 0.7);
  click("counted");
  wait(1.5);
  const held = box("counted", "held");
  go({ x: held.x + 60, y: held.y + 14 }, 0.7);
  show("counted-hover", 0.12);
  wait(0.2);
  click("held");
  lookAtGrid(300, 1.4);
  wait(0.4);
  say("11 are stuck, all in warehouse 3");
  ring(around(box("held", "first"), box("held", "last")));
  wait(2.3);
  unring();

  // ---- join ----
  say("Join the warehouses to see why");
  look(640, 300, 1.2);
  go(middle(box("held", "join")), 1);
  click("join-open");
  look(640, 340, 1.25);
  go(middle(box("join-open", "tablePicker")), 0.8);
  click("join-pick");
  go({ x: box("join-pick", "warehouses").x + 50, y: box("join-pick", "warehouses").y + 12 }, 0.8);
  click("join-ready");
  say("The foreign key is filled in for you");
  ring(box("join-ready", "pair"));
  wait(1.7);
  unring();
  go(middle(box("join-ready", "run")), 0.8);
  click("joined");
  lookAtGrid(300, 1.22);
  say("Filter to warehouse 3");
  go({ x: 420, y: 80 }, 1);
  click("why0", 0.12);
  type("why");
  wait(0.3);
  show("why");
  wait(0.4);
  say("Found it: new orders go to a closed warehouse");
  ring(around(box("why", "cityFirst"), box("why", "stateLast")));
  wait(2.6);
  unring();

  // ---- share ----
  // The camera has not moved since the join, so these turn a spot of the video into one of the page.
  const zoom = 1.22 * 1.25;
  const onStage = (x, y) => ({ x: (x - 960) / zoom + 240 + 640 / 1.22, y: (y - 518) / zoom + 300 });
  say("Every view has its own link");
  go(onStage(700, 50), 1);
  wait(0.2);
  play.clicks.push(now);
  play.share = { selected: now };
  wait(1.1);
  play.share.copied = now;
  wait(1.2);
  say("Send it over Slack to anyone on your team");
  play.share.chat = now;
  wait(1);
  play.share.pasted = now;
  wait(1.4);
  go(onStage(900, 676), 0.9);
  wait(0.25);
  play.clicks.push(now);
  wait(0.3);
  say("They open the same view");
  play.share.opened = now;
  away();
  wait(3.2);
  play.share.to = now;
  wait(0.2);
  back();

  // ---- watch ----
  say("Turn on auto-refresh, then run your fix");
  show("stuck", 0.5);
  lookAtGrid(300, 1.38);
  go(middle(box("stuck", "refreshMenu")), 1.2);
  click("refresh-menu");
  go(middle(box("refresh-menu", "every5s")), 0.7);
  click("watching");
  away();
  wait(0.9);
  show("moved1", 0.35);
  say("Your fix works: changed cells light up");
  wait(1.8);
  show("moved2", 0.35);
  wait(2.2);

  // ---- switch ----
  say("Every service is one click away, in dev and int");
  show("settled", 0.4);
  look(900, 190, 1.65);
  back();
  go(middle(box("settled", "siblings")), 1.1);
  click("services");
  wait(0.5);
  const matrix = box("services", "body");
  for (const label of ["dev", "int"]) {
    const head = box("services", label);
    ring({ x: head.x + 4, y: head.y, width: head.width - 8, height: matrix.y + matrix.height - head.y });
    wait(0.8);
  }
  wait(1.4);
  unring();
  say("Go from orders to inventory, still in dev");
  go(middle(box("services", "inventory")), 0.9);
  show("services-hover", 0.12);
  wait(0.4);
  click("inventory", 0.4);
  look(420, 230, 1.5, 1.2);
  wait(0.8);
  away();
  ring(box("inventory", "name"));
  wait(2.2);
  hush();
  unring();

  // ---- close ----
  play.window.to = now + 0.3;
  play.cards.push({
    from: now + 0.2,
    to: now + 6.2,
    lines: [
      { at: 0, y: 285, ...name },
      { at: 0.1, y: 410, string: "Read-only.", ...title },
      {
        at: 0.9,
        y: 540,
        string: "Axum  ·  Actix Web  ·  Spring Boot  ·  net/http  ·  Express  ·  Flask",
        size: 42,
        weight: 500,
      },
      { at: 1.3, y: 615, string: "Postgres  ·  MySQL  ·  MariaDB  ·  SQLite", size: 42, weight: 500 },
      { at: 2.1, y: 760, string: "github.com/mt-empty/ashurbanipal", size: 40, weight: 600, color: "#eebf72" },
    ],
  });
  wait(5.6);
  play.end = now;
  for (const entry of [...play.away, ...play.captions, ...play.rings]) entry.to ??= play.end;
  return play;
}
