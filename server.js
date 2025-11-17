// server.js
const express = require("express");
const app = express();
const http = require("http").createServer(app);
const io = require("socket.io")(http, { cors: { origin: "*" }});
const PORT = process.env.PORT || 3000;

app.use(express.static(__dirname));
app.use(express.json());

// Simple in-memory store (for demo). For production use DB.
const rooms = {}; // roomId -> room object
// Default role templates (order = execution order during night)
const defaultRoleTemplates = {
  werewolf: { id: "werewolf", name: "Werewolf", phase: "night", order: 1, ability: "killOne", privateChat: true },
  seer: { id: "seer", name: "Seer", phase: "night", order: 2, ability: "revealOne", privateChat: false },
  doctor: { id: "doctor", name: "Doctor", phase: "night", order: 3, ability: "healOne", privateChat: false },
  villager: { id: "villager", name: "Villager", phase: "day", order: 999, ability: null, privateChat: false }
};

// Utility
function ensureRoom(roomId) {
  if (!rooms[roomId]) {
    rooms[roomId] = {
      id: roomId,
      players: [], // {id, name, socketId, alive, roleId}
      roleTemplates: JSON.parse(JSON.stringify(defaultRoleTemplates)),
      phase: "lobby", // lobby, night, day, voting, ended
      activeRoleOrderIndex: 0,
      nightActions: {}, // playerId -> {action, targetId}
      votes: {}, // targetPlayerId -> count
      chat: [] // simple chat history (not persisted)
    };
  }
  return rooms[roomId];
}

// Admin REST endpoint to get room config
app.get("/room/:roomId/config", (req, res) => {
  const room = ensureRoom(req.params.roomId);
  res.json({ roleTemplates: room.roleTemplates });
});

// Simple admin update via REST (or use socket admin events)
app.post("/room/:roomId/roles", (req, res) => {
  const room = ensureRoom(req.params.roomId);
  const newRoles = req.body.roleTemplates;
  if (newRoles && typeof newRoles === "object") {
    room.roleTemplates = newRoles;
    io.to(room.id).emit("rolesUpdated", room.roleTemplates);
    return res.json({ ok: true });
  }
  res.status(400).json({ ok: false, message: "Invalid payload" });
});

io.on("connection", (socket) => {
  console.log("conn:", socket.id);

  socket.on("createRoom", ({roomId, name}) => {
    const room = ensureRoom(roomId);
    socket.join(roomId);
    const player = { id: socket.id, name: name || "Player", socketId: socket.id, alive: true, roleId: null };
    room.players.push(player);
    io.to(roomId).emit("playersUpdate", room.players);
    socket.emit("joinedRoom", roomId);
  });

  socket.on("joinRoom", ({roomId, name}) => {
    const room = ensureRoom(roomId);
    socket.join(roomId);
    const player = { id: socket.id, name: name || "Player", socketId: socket.id, alive: true, roleId: null };
    room.players.push(player);
    io.to(roomId).emit("playersUpdate", room.players);
    socket.emit("joinedRoom", roomId);
  });

  socket.on("startGame", (roomId) => {
    const room = ensureRoom(roomId);
    if (room.phase !== "lobby") return;
    // assign roles based on roleTemplates – simplistic: ensure at least one werewolf if players>=3
    const templates = Object.values(room.roleTemplates);
    // Build a simple role deck: one werewolf + rest villagers unless admin set specific counts
    // For flexibility, admin can set roles by changing roleTemplates (with counts in id like "werewolf" repeated) — but for now randomize: 1 wolf for <6 players? We'll do simple rules:
    const players = room.players;
    // choose 1 werewolf by default
    let wolfCount = 1;
    if (players.length >= 8) wolfCount = 2;
    const indices = [...Array(players.length).keys()];
    // shuffle
    for (let i = indices.length -1; i>0; i--){
      const j = Math.floor(Math.random()*(i+1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    // assign roles
    players.forEach((p, idx) => {
      p.alive = true;
      p.roleId = "villager";
    });
    for (let i=0;i<wolfCount;i++){
      const who = players[indices[i]];
      if(who) who.roleId = "werewolf";
    }
    // If seer & doctor exist in roleTemplates, give to next players (if available)
    const hasSeer = Object.values(room.roleTemplates).some(r=>r.id==="seer");
    const hasDoctor = Object.values(room.roleTemplates).some(r=>r.id==="doctor");
    let assignedExtra = wolfCount;
    if (hasSeer && players[assignedExtra]) { players[assignedExtra].roleId = "seer"; assignedExtra++; }
    if (hasDoctor && players[assignedExtra]) { players[assignedExtra].roleId = "doctor"; assignedExtra++; }

    // notify private roles
    players.forEach(p => {
      io.to(p.socketId).emit("yourRole", p.roleId);
    });

    room.phase = "night";
    room.activeRoleOrderIndex = 0;
    room.nightActions = {};
    room.votes = {};
    io.to(roomId).emit("phaseChanged", room.phase);
    startNightPhase(roomId);
  });

  socket.on("nightAction", ({roomId, actorId, action, targetId}) => {
    const room = ensureRoom(roomId);
    // store action
    room.nightActions[actorId] = { action, targetId };
    // notify admin/players
    io.to(roomId).emit("nightActionsUpdate", Object.keys(room.nightActions).length);
    // Check if all alive players with nighttime roles have acted (simplistic)
    const nightPlayers = room.players.filter(p => p.alive && room.roleTemplates[p.roleId] && room.roleTemplates[p.roleId].phase === "night");
    const acted = nightPlayers.every(p => room.nightActions[p.id]);
    if (acted) {
      // resolve actions in order
      resolveNight(roomId);
    }
  });

  socket.on("sendChat", ({roomId, channel, senderId, senderName, text}) => {
    const room = ensureRoom(roomId);
    const message = { id: Date.now()+"_"+Math.random(), channel, senderId, senderName, text, time: Date.now() };
    room.chat.push(message);
    // for wolf channel, only emit to wolves or daytime to all
    if (channel === "wolf") {
      room.players.filter(p => p.roleId === "werewolf" && p.alive).forEach(p => {
        io.to(p.socketId).emit("chatMessage", message);
      });
    } else {
      io.to(roomId).emit("chatMessage", message);
    }
  });

  socket.on("startVoting", (roomId) => {
    const room = ensureRoom(roomId);
    room.phase = "voting";
    room.votes = {};
    io.to(roomId).emit("phaseChanged", room.phase);
    io.to(roomId).emit("votesUpdate", room.votes);
  });

  socket.on("castVote", ({roomId, voterId, targetId}) => {
    const room = ensureRoom(roomId);
    if (!room.votes) room.votes = {};
    room.votes[targetId] = (room.votes[targetId] || 0) + 1;
    io.to(roomId).emit("votesUpdate", room.votes);
    // Optionally auto-resolve when all alive voted — simple check:
    const aliveCount = room.players.filter(p => p.alive).length;
    const totalVotes = Object.values(room.votes).reduce((a,b)=>a+b,0);
    if (totalVotes >= aliveCount) {
      // find highest voted
      let max = 0, chosen = null;
      Object.entries(room.votes).forEach(([t, c]) => {
        if (c > max) { max = c; chosen = t; }
      });
      if (chosen) {
        const victim = room.players.find(p => p.id === chosen);
        if (victim) {
          victim.alive = false;
          io.to(roomId).emit("playerExecuted", { id: victim.id, name: victim.name });
        }
      }
      // move to next night or check end
      checkEndOrNextNight(roomId);
    }
  });

  socket.on("adminUpdateRoles", ({roomId, roleTemplates}) => {
    const room = ensureRoom(roomId);
    room.roleTemplates = roleTemplates;
    io.to(roomId).emit("rolesUpdated", room.roleTemplates);
  });

  socket.on("disconnect", () => {
    // remove player from any rooms
    Object.values(rooms).forEach(room => {
      const idx = room.players.findIndex(p=>p.socketId===socket.id);
      if (idx !== -1) {
        room.players.splice(idx,1);
        io.to(room.id).emit("playersUpdate", room.players);
      }
    });
  });
});

// Helpers: night flow
function startNightPhase(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  room.phase = "night";
  room.activeRoleOrderIndex = 1; // use order starting from 1
  // get sorted roles by order
  room.sortedNightRoles = Object.values(room.roleTemplates)
    .filter(r=>r.phase==="night")
    .sort((a,b)=> (a.order||0) - (b.order||0));
  io.to(roomId).emit("phaseChanged", room.phase);
  // begin with first role
  proceedToNextActiveRole(roomId);
}

function proceedToNextActiveRole(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const idx = room.activeRoleOrderIndex - 1;
  if (idx >= room.sortedNightRoles.length) {
    // all done
    resolveNight(roomId);
    return;
  }
  const activeRole = room.sortedNightRoles[idx];
  room.currentActiveRole = activeRole;
  // notify players which role should wake
  // only notify players who have that role
  room.players.forEach(p => {
    if (p.roleId === activeRole.id && p.alive) {
      io.to(p.socketId).emit("roleWakeUp", activeRole);
    } else {
      // others get a message to stay silent
      io.to(p.socketId).emit("roleSleep", activeRole.id);
    }
  });
}

function resolveNight(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  // resolve in role order (we will interpret actions in simple deterministic way)
  // Collect kill target(s) and heal target(s)
  let killTargets = [];
  let healTargets = [];
  const actions = room.nightActions;
  Object.entries(actions).forEach(([actorId, act]) => {
    if (!act) return;
    const p = room.players.find(x=>x.id===actorId);
    if(!p || !p.alive) return;
    // interpret ability
    const role = p.roleId;
    if (act.action === "killOne") killTargets.push(act.targetId);
    if (act.action === "healOne") healTargets.push(act.targetId);
    if (act.action === "revealOne") {
      // reveal target role to seer only (emit private)
      const target = room.players.find(x=>x.id===act.targetId);
      if (target) {
        io.to(p.socketId).emit("seerResult", { targetId: target.id, roleId: target.roleId, name: target.name });
      }
    }
  });
  // Determine actual kills (killTargets minus heals)
  // simple: if any killTarget exists and not healed, mark dead
  // allow multiple wolves — pick most targeted
  if (killTargets.length>0) {
    // count
    const counts = {};
    killTargets.forEach(t => counts[t] = (counts[t]||0)+1);
    // choose max
    let max = 0, chosen = null;
    Object.entries(counts).forEach(([k,v]) => { if(v>max){max=v; chosen=k;}});
    const healed = healTargets.includes(chosen);
    if (!healed) {
      const victim = room.players.find(p => p.id === chosen);
      if (victim) {
        victim.alive = false;
        io.to(room.id).emit("nightKill", { id: victim.id, name: victim.name });
      }
    } else {
      io.to(room.id).emit("nightPrevented", { id: chosen });
    }
  }
  // reset night actions
  room.nightActions = {};
  // move to day
  room.phase = "day";
  io.to(room.id).emit("phaseChanged", room.phase);
  io.to(room.id).emit("playersUpdate", room.players);
}

function checkEndOrNextNight(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const alive = room.players.filter(p => p.alive);
  const wolves = alive.filter(p => p.roleId === "werewolf");
  const villagers = alive.filter(p => p.roleId !== "werewolf");
  if (wolves.length === 0) {
    room.phase = "ended";
    io.to(roomId).emit("gameEnded", { winner: "Villagers" });
    return;
  }
  if (wolves.length >= villagers.length) {
    room.phase = "ended";
    io.to(roomId).emit("gameEnded", { winner: "Werewolves" });
    return;
  }
  // else continue to night
  setTimeout(() => startNightPhase(roomId), 1500);
}

http.listen(PORT, () => console.log("Server on", PORT));
