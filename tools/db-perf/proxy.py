"""Counting wire proxy for Postgres and MySQL, with simulated network delay.

usage: proxy.py pg|mysql UPSTREAM_HOST UPSTREAM_PORT CONTROL_PORT NAME=LISTEN_PORT ...

Control, over HTTP on CONTROL_PORT: /stats returns the counters per listener as
JSON, /delay?ms=N sets the one-way delay, /log?on=1 clears and starts the
statement log, /log?on=0 stops it.

A round trip is a client message sent after the server last said it was ready
(Postgres), or a command that expects a reply (MySQL). Messages a driver sends
together before waiting count once. Connections must be plaintext: a TLS
upgrade is counted under `tls` and the rest of that connection is not read.
"""

import asyncio
import json
import struct
import sys
import time
from urllib.parse import parse_qs, urlparse

PROTOCOL, UP_HOST, UP_PORT, CONTROL = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
LISTENERS = dict(arg.split("=") for arg in sys.argv[5:])
COUNTERS = ("connections", "round_trips", "statements", "cancels", "tls")
DELAY = 0.0
LOG_ON = False
stats = {name: {**dict.fromkeys(COUNTERS, 0), "log": []} for name in LISTENERS}
next_conn_id = 0

PG_SSL, PG_GSS, PG_CANCEL = 80877103, 80877104, 80877102
MY_NO_REPLY = {0x01, 0x18, 0x19}  # QUIT, STMT_SEND_LONG_DATA, STMT_CLOSE
MY_TEXT = {0x03: "QUERY", 0x16: "PREPARE"}
MY_NAMES = {0x0E: "PING", 0x17: "EXECUTE", 0x1F: "RESET_CONNECTION", 0x11: "CHANGE_USER"}


async def pump(reader, writer, on_bytes):
    """Forwards bytes after DELAY, keeping order and letting chunks overlap in flight."""
    queue: asyncio.Queue = asyncio.Queue()

    async def read():
        while True:
            data = await reader.read(65536)
            queue.put_nowait((time.monotonic() + DELAY, data))
            if not data:
                return
            on_bytes(data)

    async def write():
        while True:
            due, data = await queue.get()
            # The event loop's timer has 1 ms granularity, so short waits finish by yielding.
            wait = due - time.monotonic()
            if wait > 0.002:
                await asyncio.sleep(wait - 0.0015)
            while time.monotonic() < due:
                await asyncio.sleep(0)
            if not data:
                writer.close()
                return
            writer.write(data)
            await writer.drain()

    await asyncio.gather(read(), write(), return_exceptions=True)


def log(s, cid, text):
    if LOG_ON:
        s["log"].append(f"{cid} {' '.join(text.split())[:200]}")


def pg_parsers(s, cid):
    st = {"cbuf": b"", "sbuf": b"", "untyped": True, "single": 0, "ready": False, "dead": False}

    def on_client(data):
        if st["dead"]:
            return
        b = st["cbuf"] + data
        while True:
            if st["untyped"]:
                if len(b) < 8:
                    break
                length, code = struct.unpack("!ii", b[:8])
                if len(b) < length:
                    break
                if code in (PG_SSL, PG_GSS):
                    st["single"] += 1
                elif code == PG_CANCEL:
                    s["cancels"] += 1
                    st["untyped"] = False
                else:
                    s["connections"] += 1
                    st["untyped"] = False
                b = b[length:]
                continue
            if len(b) < 5:
                break
            kind = b[0:1]
            length = struct.unpack("!i", b[1:5])[0]
            if len(b) < 1 + length:
                break
            body = b[5 : 1 + length]
            if st["ready"] and kind != b"X":
                s["round_trips"] += 1
                st["ready"] = False
            if kind == b"Q":
                s["statements"] += 1
                log(s, cid, "Q " + body[:-1].decode(errors="replace"))
            elif kind == b"P":
                s["statements"] += 1
                log(s, cid, "P " + body.partition(b"\0")[2].split(b"\0")[0].decode(errors="replace"))
            elif kind == b"E":
                log(s, cid, "E")
            b = b[1 + length :]
        st["cbuf"] = b

    def on_server(data):
        if st["dead"]:
            return
        b = st["sbuf"] + data
        while True:
            if st["single"]:
                if not b:
                    break
                st["single"] -= 1
                if b[0:1] in (b"S", b"G"):
                    s["tls"] += 1
                    st["dead"] = True
                    return
                b = b[1:]
                continue
            if len(b) < 5:
                break
            length = struct.unpack("!i", b[1:5])[0]
            if len(b) < 1 + length:
                break
            if b[0:1] == b"Z":
                st["ready"] = True
            b = b[1 + length :]
        st["sbuf"] = b

    return on_client, on_server


def mysql_parsers(s, cid):
    st = {"cbuf": b"", "dead": False}
    s["connections"] += 1

    def on_client(data):
        if st["dead"]:
            return
        b = st["cbuf"] + data
        while len(b) >= 4:
            length = b[0] | b[1] << 8 | b[2] << 16
            seq = b[3]
            if len(b) < 4 + length:
                break
            body = b[4 : 4 + length]
            # A 32-byte handshake reply with CLIENT_SSL set is a TLS upgrade request.
            if seq == 1 and length == 32 and struct.unpack("<I", body[:4])[0] & 0x800:
                s["tls"] += 1
                st["dead"] = True
                return
            if seq == 0 and body:
                command = body[0]
                if command not in MY_NO_REPLY:
                    s["round_trips"] += 1
                if command in MY_TEXT:
                    s["statements"] += 1
                    log(s, cid, f"{MY_TEXT[command]} {body[1:].decode(errors='replace')}")
                else:
                    log(s, cid, MY_NAMES.get(command, f"COMMAND {command:#04x}"))
            b = b[4 + length :]
        st["cbuf"] = b

    return on_client, lambda _data: None


def make_handler(name):
    s = stats[name]

    async def handle(creader, cwriter):
        global next_conn_id
        next_conn_id += 1
        sreader, swriter = await asyncio.open_connection(UP_HOST, UP_PORT)
        parsers = pg_parsers if PROTOCOL == "pg" else mysql_parsers
        on_client, on_server = parsers(s, next_conn_id)
        await asyncio.gather(pump(creader, swriter, on_client), pump(sreader, cwriter, on_server))

    return handle


async def control(reader, writer):
    global DELAY, LOG_ON
    request = (await reader.readline()).decode()
    while (await reader.readline()) not in (b"\r\n", b"\n", b""):
        pass
    url = urlparse(request.split()[1])
    query = parse_qs(url.query)
    if url.path == "/delay":
        DELAY = float(query["ms"][0]) / 1000
    elif url.path == "/log":
        LOG_ON = query.get("on", ["0"])[0] == "1"
        if LOG_ON:
            for s in stats.values():
                s["log"].clear()
    body = json.dumps({"delay_ms": DELAY * 1000, "stats": stats}).encode()
    writer.write(b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
    await writer.drain()
    writer.close()


async def main():
    servers = [await asyncio.start_server(make_handler(n), "127.0.0.1", int(p)) for n, p in LISTENERS.items()]
    servers.append(await asyncio.start_server(control, "127.0.0.1", CONTROL))
    print("proxy ready", flush=True)
    await asyncio.gather(*(server.serve_forever() for server in servers))


asyncio.run(main())
