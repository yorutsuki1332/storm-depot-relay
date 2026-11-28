const crypto = require("crypto");
const http = require("http");

const PORT = Number(process.env.PORT) || 8787;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const NAMES = ["林", "周", "安", "候補"];
const rooms = new Map();

function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}

function send(socket, value) {
  if (!socket || socket.destroyed) return;
  socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(value), "utf8")));
}

function rosterOf(room) {
  return room.members.map((member) => ({
    slot: member.slot,
    clientId: member.id,
    name: NAMES[member.slot] || "候補",
    connected: true,
    ready: member.ready,
    host: member.id === room.hostClientId,
  }));
}

function broadcast(room, value, exceptId) {
  for (const member of room.members) {
    if (exceptId && member.id === exceptId) continue;
    send(member.socket, value);
  }
}

function freshCode() {
  for (let i = 0; i < 40; i += 1) {
    const code = String(1000 + Math.floor(Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return "";
}

function freeSlot(room) {
  const used = new Set(room.members.map((member) => member.slot));
  for (let slot = 0; slot < 4; slot += 1) {
    if (!used.has(slot)) return slot;
  }
  return -1;
}

function reply(client, value) {
  send(client.socket, value);
}

function fail(client, message) {
  reply(client, { type: "ERROR", message });
}

function removeMember(client) {
  const room = client.room;
  const member = client.member;
  if (!room || !member || client.gone) return;
  client.gone = true;
  client.room = null;
  client.member = null;
  const wasHost = room.hostClientId === member.id;
  const slot = member.slot;
  const clientId = member.id;
  room.members = room.members.filter((item) => item !== member);
  if (room.members.length === 0) {
    rooms.delete(room.code);
    return;
  }
  if (wasHost) {
    room.members.sort((a, b) => a.slot - b.slot);
    room.hostClientId = room.members[0].id;
    broadcast(room, {
      type: "HOST_CHANGED",
      roomCode: room.code,
      hostClientId: room.hostClientId,
      clientId,
      slot,
      roster: rosterOf(room),
    });
  }
  broadcast(room, {
    type: "PLAYER_LEFT",
    roomCode: room.code,
    hostClientId: room.hostClientId,
    clientId,
    slot,
    roster: rosterOf(room),
  });
}

function onCreate(client) {
  if (client.room) {
    fail(client, "已在房間內");
    return;
  }
  const code = freshCode();
  if (!code) {
    fail(client, "目前開不了新房間");
    return;
  }
  const member = { id: client.id, socket: client.socket, slot: 0, ready: false };
  const room = { code, hostClientId: client.id, started: false, actionSeq: 0, members: [member] };
  rooms.set(code, room);
  client.room = room;
  client.member = member;
  reply(client, {
    type: "ROOM_CREATED",
    roomCode: code,
    clientId: client.id,
    hostClientId: client.id,
    slot: 0,
    host: true,
    roster: rosterOf(room),
  });
}

function onJoin(client, message) {
  if (client.room) {
    fail(client, "已在房間內");
    return;
  }
  const code = String(message.roomCode || "");
  if (!/^\d{4}$/.test(code)) {
    fail(client, "房號必須是 4 位數字");
    return;
  }
  const room = rooms.get(code);
  if (!room) {
    fail(client, "房號不存在");
    return;
  }
  if (room.started) {
    fail(client, "對局已開始");
    return;
  }
  const slot = freeSlot(room);
  if (slot < 0) {
    fail(client, "房間已滿");
    return;
  }
  const member = { id: client.id, socket: client.socket, slot, ready: false };
  room.members.push(member);
  client.room = room;
  client.member = member;
  const roster = rosterOf(room);
  reply(client, {
    type: "JOINED",
    roomCode: code,
    clientId: client.id,
    hostClientId: room.hostClientId,
    slot,
    host: false,
    roster,
  });
  broadcast(room, {
    type: "ROSTER",
    roomCode: code,
    hostClientId: room.hostClientId,
    roster,
  }, client.id);
}

function onReady(client, message) {
  if (!client.member || !client.room) {
    fail(client, "尚未加入房間");
    return;
  }
  client.member.ready = message.ready === true;
  broadcast(client.room, {
    type: "PLAYER_READY",
    roomCode: client.room.code,
    hostClientId: client.room.hostClientId,
    slot: client.member.slot,
    clientId: client.id,
    ready: client.member.ready,
    roster: rosterOf(client.room),
  });
}

function onStart(client) {
  const room = client.room;
  if (!room || !client.member) {
    fail(client, "尚未加入房間");
    return;
  }
  if (room.hostClientId !== client.id) {
    fail(client, "只有房主可以開始");
    return;
  }
  if (room.members.length < 2) {
    fail(client, "至少需要 2 人");
    return;
  }
  if (room.members.some((member) => !member.ready)) {
    fail(client, "還有人未準備");
    return;
  }
  room.started = true;
  broadcast(room, {
    type: "START_MATCH",
    roomCode: room.code,
    hostClientId: room.hostClientId,
    roster: rosterOf(room),
  });
}

function onSnapshot(client, message) {
  const room = client.room;
  if (!room || !client.member) {
    fail(client, "尚未加入房間");
    return;
  }
  if (room.hostClientId !== client.id) {
    fail(client, "只有房主可以廣播狀態");
    return;
  }
  broadcast(room, {
    type: "STATE_SNAPSHOT",
    roomCode: room.code,
    hostClientId: room.hostClientId,
    clientId: client.id,
    payloadJson: typeof message.payloadJson === "string" ? message.payloadJson : "",
  }, client.id);
}

function onAction(client, message) {
  const room = client.room;
  if (!room || !client.member) {
    fail(client, "尚未加入房間");
    return;
  }
  room.actionSeq += 1;
  const actionId = room.actionSeq;
  reply(client, { type: "ACTION_ACK", actionId, roomCode: room.code });
  const host = room.members.find((member) => member.id === room.hostClientId);
  if (!host || host.id === client.id) return;
  send(host.socket, {
    type: "ACTION_REQUEST",
    roomCode: room.code,
    clientId: client.id,
    slot: client.member.slot,
    actionId,
    payloadJson: typeof message.payloadJson === "string" ? message.payloadJson : "",
  });
}

function onFullSync(client) {
  const room = client.room;
  if (!room || !client.member) {
    fail(client, "尚未加入房間");
    return;
  }
  const host = room.members.find((member) => member.id === room.hostClientId);
  if (!host || host.id === client.id) return;
  send(host.socket, {
    type: "REQUEST_FULL_SYNC",
    roomCode: room.code,
    clientId: client.id,
    slot: client.member.slot,
    hostClientId: room.hostClientId,
  });
}

function onText(client, text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch (error) {
    fail(client, "封包不是 JSON");
    return;
  }
  const type = message && message.type;
  if (type === "CREATE_ROOM") onCreate(client);
  else if (type === "JOIN_ROOM") onJoin(client, message);
  else if (type === "PLAYER_READY") onReady(client, message);
  else if (type === "START_MATCH") onStart(client);
  else if (type === "STATE_SNAPSHOT") onSnapshot(client, message);
  else if (type === "ACTION_REQUEST") onAction(client, message);
  else if (type === "REQUEST_FULL_SYNC") onFullSync(client);
  else if (type === "PLAYER_LEFT") removeMember(client);
  else fail(client, "未知封包");
}

function consume(buffer, client) {
  let rest = buffer;
  while (rest.length >= 2) {
    const opcode = rest[0] & 0x0f;
    const masked = (rest[1] & 0x80) !== 0;
    let length = rest[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (rest.length < 4) return rest;
      length = rest.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (rest.length < 10) return rest;
      if (rest.readUInt32BE(2) !== 0) {
        client.socket.destroy();
        return Buffer.alloc(0);
      }
      length = rest.readUInt32BE(6);
      offset = 10;
    }
    if (length > 262144) {
      client.socket.destroy();
      return Buffer.alloc(0);
    }
    const maskLength = masked ? 4 : 0;
    if (rest.length < offset + maskLength + length) return rest;
    const payload = Buffer.alloc(length);
    if (masked) {
      const mask = rest.subarray(offset, offset + 4);
      for (let i = 0; i < length; i += 1) payload[i] = rest[offset + 4 + i] ^ mask[i & 3];
    } else {
      rest.copy(payload, 0, offset, offset + length);
    }
    rest = rest.subarray(offset + maskLength + length);
    if (opcode === 0x8) {
      removeMember(client);
      client.socket.destroy();
      return Buffer.alloc(0);
    }
    if (opcode === 0x9) {
      if (!client.socket.destroyed) client.socket.write(encodeFrame(0xa, payload));
      continue;
    }
    if (opcode === 0x1) onText(client, payload.toString("utf8"));
  }
  return rest;
}

const server = http.createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  response.end("storm-depot relay");
});

server.on("upgrade", (request, socket) => {
  const key = request.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash("sha1").update(String(key) + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
  );
  const client = {
    id: crypto.randomBytes(8).toString("hex"),
    socket,
    room: null,
    member: null,
    gone: false,
  };
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    buffer = consume(buffer, client);
  });
  socket.on("close", () => removeMember(client));
  socket.on("error", () => removeMember(client));
});

const HOST = process.env.HOST || "0.0.0.0";
server.listen(PORT, HOST, () => {
  console.log("storm-depot relay ws://" + HOST + ":" + PORT);
});
