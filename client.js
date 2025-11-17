// client.js
const socket = io();

let my = { id: null, name: null, roomId: null, role: null, alive: true };
let currentChannel = "day";
let roleTemplates = null;

document.addEventListener("DOMContentLoaded", () => {
  // elements
  const roomInput = document.getElementById("roomInput");
  const nameInput = document.getElementById("nameInput");
  const createBtn = document.getElementById("createBtn");
  const joinBtn = document.getElementById("joinBtn");
  const lobby = document.getElementById("lobby");
  const game = document.getElementById("game");
  const playersList = document.getElementById("playersList");
  const startGameBtn = document.getElementById("startGameBtn");
  const roleDisplay = document.getElementById("roleDisplay");
  const aliveDisplay = document.getElementById("aliveDisplay");
  const actionArea = document.getElementById("actionArea");
  const phaseDisplay = document.getElementById("phaseDisplay");
  const roomIdDisplay = document.getElementById("roomIdDisplay");
  const startVoteBtn = document.getElementById("startVoteBtn");
  const chatWindow = document.getElementById("chatWindow");
  const chatText = document.getElementById("chatText");
  const sendChat = document.getElementById("sendChat");
  const themeSelect = document.getElementById("themeSelect");
  const openAdmin = document.getElementById("openAdmin");

  createBtn.onclick = () => {
    const room = (roomInput.value || "room1").trim();
    const name = (nameInput.value || "You").trim();
    my.name = name;
    my.roomId = room;
    socket.emit("createRoom", { roomId: room, name });
  };
  joinBtn.onclick = () => {
    const room = (roomInput.value || "room1").trim();
    const name = (nameInput.value || "You").trim();
    my.name = name;
    my.roomId = room;
    socket.emit("joinRoom", { roomId: room, name });
  };

  openAdmin.onclick = () => {
    // open admin page in new tab
    window.open("/admin.html?room=" + encodeURIComponent(my.roomId || "room1"), "_blank");
  };

  socket.on("joinedRoom", (roomId) => {
    lobby.classList.add("hidden");
    game.classList.remove("hidden");
    roomIdDisplay.innerText = roomId;
    my.id = socket.id;
  });

  socket.on("playersUpdate", (players) => {
    // render players with vote overlay
    playersList.innerHTML = "";
    players.forEach(p => {
      const li = document.createElement("li");
      li.className = "playerCard";
      li.dataset.id = p.id;
      li.innerHTML = `
        <div class="avatar">${p.name[0] ? p.name[0].toUpperCase() : "?"}</div>
        <div class="pname">${p.name}</div>
        <div class="voteBadge" id="vote-${p.id}">0</div>
        <div class="status">${p.alive ? "Alive" : "Dead"}</div>
      `;
      // clicking on player to target (for role actions / voting)
      li.onclick = () => {
        if (!my.alive) return;
        if (phaseDisplay.innerText === "night" && my.role === "werewolf") {
          // send kill action
          socket.emit("nightAction", { roomId: my.roomId, actorId: my.id, action: "killOne", targetId: p.id });
          alert("Selected " + p.name + " to kill (sent)");
        } else if (phaseDisplay.innerText === "voting") {
          // cast vote
          socket.emit("castVote", { roomId: my.roomId, voterId: my.id, targetId: p.id });
        }
      };
      playersList.appendChild(li);
    });
  });

  socket.on("yourRole", (roleId) => {
    my.role = roleId;
    roleDisplay.innerText = "Role: " + roleId;
  });

  socket.on("phaseChanged", (phase) => {
    phaseDisplay.innerText = phase;
    // clear action area
    actionArea.innerHTML = "";
    if (phase === "night") {
      actionArea.innerText = "Night: Waiting for roles to wake...";
    } else if (phase === "day") {
      actionArea.innerText = "Day: Discuss!";
    } else if (phase === "voting") {
      actionArea.innerText = "Voting: Click on a player to vote";
    }
  });

  socket.on("roleWakeUp", (roleObj) => {
    if (roleObj && my.role === roleObj.id && my.alive) {
      // show ability UI depending on ability
      actionArea.innerHTML = `<div>Wake up: ${roleObj.name}</div><div>Click a player to target with your ability.</div>`;
      if (roleObj.id === "werewolf") {
        actionArea.innerHTML += `<div class="hint">Click player card to attack</div>`;
      } else if (roleObj.id === "seer") {
        actionArea.innerHTML += `<div class="hint">Click a player to reveal</div>`;
      } else if (roleObj.id === "doctor") {
        actionArea.innerHTML += `<div class="hint">Click a player to heal</div>`;
      }
    } else {
      // others
      actionArea.innerHTML = `<div>Someone is using their night ability...</div>`;
    }
  });

  socket.on("roleSleep", (roleId) => {
    // hide action area for others
    actionArea.innerHTML = `<div>Waiting for ${roleId} to act...</div>`;
  });

  socket.on("seerResult", (data) => {
    alert("Seer result: " + data.name + " is " + data.roleId);
  });

  socket.on("nightKill", (victim) => {
    appendSystem(`${victim.name} was killed at night.`);
  });

  socket.on("nightPrevented", (info) => {
    appendSystem("A kill was prevented last night.");
  });

  socket.on("playersUpdate", (players) => {
    // update alive status & names
    document.querySelectorAll(".playerCard").forEach(pc => {
      const id = pc.dataset.id;
      const p = players.find(x=>x.id===id);
      if (p) {
        pc.querySelector(".pname").innerText = p.name;
        pc.querySelector(".status").innerText = p.alive ? "Alive" : "Dead";
      }
    });
  });

  socket.on("votesUpdate", (votes) => {
    // votes: map targetId->count
    document.querySelectorAll(".voteBadge").forEach(b => b.innerText = "0");
    Object.entries(votes || {}).forEach(([id,count])=>{
      const el = document.getElementById("vote-"+id);
      if (el) el.innerText = count;
    });
  });

  startGameBtn.onclick = () => {
    if (!my.roomId) return alert("Join a room first");
    socket.emit("startGame", my.roomId);
  };
  startVoteBtn.onclick = () => {
    if (!my.roomId) return alert("Join a room first");
    socket.emit("startVoting", my.roomId);
  };

  // chat
  document.querySelectorAll(".chatTab").forEach(btn => {
    btn.onclick = () => {
      currentChannel = btn.dataset.channel;
      chatWindow.innerHTML = "";
    };
  });
  sendChat.onclick = () => {
    const text = chatText.value.trim();
    if (!text) return;
    socket.emit("sendChat", { roomId: my.roomId, channel: currentChannel, senderId: my.id, senderName: my.name, text });
    chatText.value = "";
  };
  socket.on("chatMessage", (msg) => {
    // filter channel (wolf channel may be sent only to wolves)
    if (msg.channel === currentChannel) {
      const el = document.createElement("div");
      el.className = "chatMsg";
      el.innerHTML = `<b>${msg.senderName}:</b> ${msg.text}`;
      chatWindow.appendChild(el);
      chatWindow.scrollTop = chatWindow.scrollHeight;
    }
  });

  socket.on("rolesUpdated", (rt) => {
    roleTemplates = rt;
    appendSystem("Roles config updated");
  });

  socket.on("gameEnded", (info) => {
    appendSystem("Game ended. Winner: " + info.winner);
  });

  function appendSystem(text) {
    const e = document.createElement("div");
    e.className = "chatSystem";
    e.innerText = text;
    chatWindow.appendChild(e);
    chatWindow.scrollTop = chatWindow.scrollHeight;
  }

  // theme
  themeSelect.onchange = () => {
    document.body.className = themeSelect.value;
  };
});
