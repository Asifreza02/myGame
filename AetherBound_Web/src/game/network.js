// WebSocket Network Client for Real-Time Multiplayer Sync

export class NetworkClient {
  constructor(role = 'player', callbacks = {}, room = 'default', matchConfig = {}, playerName = '') {
    this.role = role;
    this.callbacks = callbacks;
    this.room = room;
    this.matchConfig = matchConfig;
    this.playerName = playerName;
    this.ws = null;
    this.connected = false;
    this.clientId = null;
    this.reconnectAttempts = 0;
    this.reconnectTimeout = null;
    this.connectTimeout = null;
    this.connectWatchdog = null;
    this.heartbeatWatchdog = null;
    this.lastMessageAt = 0;
    this.dataStalled = false;
    this.isDestroyed = false;
    this.connectionWarningShown = false;
    this.attackSequence = 0;
    this.reconnectToken = this.loadReconnectToken(room);

    this.connectTimeout = setTimeout(() => {
      this.connectTimeout = null;
      this.connect();
    }, 0);
  }

  reconnectStorageKey(room) {
    return `aetherbound_reconnect:${room}`;
  }

  loadReconnectToken(room) {
    try {
      return localStorage.getItem(this.reconnectStorageKey(room)) || '';
    } catch (error) {
      console.warn('Could not load the reconnect session:', error);
      return '';
    }
  }

  saveReconnectToken(room, token) {
    try {
      if (room !== this.room) localStorage.removeItem(this.reconnectStorageKey(this.room));
      localStorage.setItem(this.reconnectStorageKey(room), token);
    } catch (error) {
      console.warn('Could not save the reconnect session:', error);
    }
  }

  resolveServerUrl() {
    const pageProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const isLocalDevPort = ['localhost', '127.0.0.1'].includes(window.location.hostname) || window.location.port === '3000';
    return process.env.NEXT_PUBLIC_GAME_SERVER_URL ||
      (isLocalDevPort ? `${pageProtocol}//${window.location.hostname}:3001` : `${pageProtocol}//${window.location.host}`);
  }

  clearWatchdogs() {
    if (this.connectWatchdog) {
      clearTimeout(this.connectWatchdog);
      this.connectWatchdog = null;
    }
    if (this.heartbeatWatchdog) {
      clearInterval(this.heartbeatWatchdog);
      this.heartbeatWatchdog = null;
    }
  }

  startWatchdogs(ws) {
    this.clearWatchdogs();

    // Abort hanging WebSocket handshake if server is unreachable
    this.connectWatchdog = setTimeout(() => {
      this.connectWatchdog = null;
      if (!this.isDestroyed && this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        try { ws.close(); } catch (_) {}
      }
    }, 5500);

    // Detect silent/stalled streams without blocking local game loop
    this.heartbeatWatchdog = setInterval(() => {
      if (this.isDestroyed || this.ws !== ws) return;
      if (!this.connected) return;
      const silentMs = Date.now() - (this.lastMessageAt || 0);
      if (silentMs > 3000 && !this.dataStalled) {
        this.dataStalled = true;
        this.callbacks.onDataStallChange?.(true);
      }
      // If half-open socket is completely silent for >12s, recycle it cleanly in background
      if (silentMs > 12000) {
        this.lastMessageAt = Date.now();
        try { ws.close(4000, 'Stream stalled'); } catch (_) {}
      }
    }, 1000);
  }

  connect() {
    if (this.isDestroyed) return;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    const serverUrl = this.resolveServerUrl();
    const wsUrl = new URL(serverUrl);
    wsUrl.searchParams.set('room', this.room);
    wsUrl.searchParams.set('mode', this.matchConfig.mode || 'ffa');
    if (this.matchConfig.seed) wsUrl.searchParams.set('seed', String(this.matchConfig.seed));
    if (this.matchConfig.fillBots !== undefined) wsUrl.searchParams.set('bots', String(this.matchConfig.fillBots));
    if (this.reconnectToken) wsUrl.searchParams.set('token', this.reconnectToken);
    const resolvedName = this.playerName || (typeof window !== 'undefined' ? (new URLSearchParams(window.location.search).get('name') || localStorage.getItem('aetherbound_player_name')) : '');
    if (resolvedName) wsUrl.searchParams.set('name', resolvedName);

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      console.warn('WebSocket creation failed, continuing offline & retrying:', err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.startWatchdogs(ws);

    ws.onopen = () => {
      if (this.isDestroyed || this.ws !== ws) return;
      if (this.connectWatchdog) {
        clearTimeout(this.connectWatchdog);
        this.connectWatchdog = null;
      }
      this.connected = true;
      this.lastMessageAt = Date.now();
      this.dataStalled = false;
      this.reconnectAttempts = 0;
      this.connectionWarningShown = false;
      this.callbacks.onDataStallChange?.(false);
      if (this.callbacks.onConnected) this.callbacks.onConnected();
    };

    ws.onmessage = (event) => {
      if (this.isDestroyed || this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      if (this.dataStalled) {
        this.dataStalled = false;
        this.callbacks.onDataStallChange?.(false);
      }
      try {
        const msg = JSON.parse(event.data);
        this.handleMessage(msg);
      } catch (err) {
        console.error('Error handling WebSocket message:', err);
      }
    };

    ws.onclose = () => {
      if (this.isDestroyed || this.ws !== ws) return;
      this.clearWatchdogs();
      const wasConnected = this.connected;
      this.connected = false;
      this.dataStalled = false;
      if (wasConnected && this.callbacks.onDisconnected) {
        this.callbacks.onDisconnected();
      } else if (!wasConnected && this.callbacks.onConnectionFailed) {
        this.callbacks.onConnectionFailed();
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      if (!this.isDestroyed && this.ws === ws && !this.connectionWarningShown) {
        console.warn(`Could not connect to game server at ${wsUrl}. Continuing locally while retrying.`);
        this.connectionWarningShown = true;
      }
    };
  }

  scheduleReconnect() {
    if (this.isDestroyed || this.reconnectTimeout) return;
    this.reconnectAttempts++;
    const delay = Math.min(12_000, 1_000 * (2 ** Math.min(this.reconnectAttempts, 3))) + Math.floor(Math.random() * 400);
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.connect();
    }, delay);
  }

  destroy() {
    this.isDestroyed = true;
    this.clearWatchdogs();
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.connected = false;
    this.dataStalled = false;
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      this.ws.onopen = null;
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
  }

  handleMessage(msg) {
    switch (msg.type) {
      case 'INIT_STATE':
        this.clientId = msg.playerId || msg.clientId;
        this.role = 'player';
        if (msg.reconnectToken) {
          this.saveReconnectToken(msg.room || this.room, msg.reconnectToken);
          this.reconnectToken = msg.reconnectToken;
        }
        if (msg.room && msg.room !== this.room) {
          this.room = msg.room;
          const url = new URL(window.location.href);
          url.searchParams.set('room', msg.room);
          window.history.replaceState(window.history.state, '', url);
        }
        if (this.callbacks.onInitState) this.callbacks.onInitState(msg);
        break;

      case 'MATCH_STATE':
        if (this.callbacks.onMatchState) this.callbacks.onMatchState(msg.snapshot);
        break;
      case 'MATCH_STARTED':
        if (this.callbacks.onMatchStarted) this.callbacks.onMatchStarted(msg);
        break;
      case 'MATCH_RESULTS':
        if (this.callbacks.onMatchResults) this.callbacks.onMatchResults(msg);
        break;
      case 'PLAYER_JOINED':
      case 'PLAYER_ELIMINATED':
      case 'PLAYER_DISCONNECTED':
      case 'PLAYER_RECONNECTED':
      case 'PLAYER_DAMAGED':
      case 'PLAYER_ATTACKED':
      case 'ATTACK_RESULT':
      case 'ITEM_COLLECTED':
      case 'ABILITY_USED':
      case 'ABILITY_RESULT':
      case 'HAZARD_DEPLOYED':
      case 'DRAGON_DAMAGED':
      case 'DRAGON_ATTACK_TELEGRAPH':
      case 'DRAGON_ATTACK_RESOLVED':
      case 'DRAGON_PHASE_CHANGED':
      case 'WORLD_HAZARD_WARNING':
      case 'ROOM_FULL':
      case 'WEAPON_CRAFTED':
      case 'WEAPON_EQUIPPED':
      case 'WEAPON_FIRED':
      case 'WEAPON_FIRE_RESULT':
      case 'CRAFT_RESULT':
      case 'ITEM_SPAWNED':
      case 'STICK_EQUIPPED':
      case 'POWER_SLOT_CHANGED':
      case 'SKILL_COUNT_CHANGED':
      case 'STATUS_EFFECT_APPLIED':
      case 'TRAP_DEPLOYED':
      case 'TRAP_TRIGGERED':
      case 'SPELL_CAST':
      case 'DRAGON_STUNNED':
      case 'DRAGON_LANDED':
      case 'DRAGON_TAKEOFF':
      case 'DRAGON_LANDING_TELEGRAPH':
      case 'POWER_COOLDOWN':
      case 'MOB_SPAWNED':
      case 'MOB_DAMAGED':
      case 'MOB_ATTACK':
      case 'MOB_DEFEATED':
      case 'MOB_ESCALATION':
        if (this.callbacks.onGameEvent) this.callbacks.onGameEvent(msg);
        break;
      case 'SESSION_IN_USE':
        if (this.callbacks.onSessionInUse) this.callbacks.onSessionInUse(msg.message);
        this.destroy();
        break;

      case 'RUNNER_UPDATE':
        if (this.callbacks.onRunnerUpdate) this.callbacks.onRunnerUpdate(msg.state);
        break;

      case 'SABOTEUR_UPDATE':
        if (this.callbacks.onSaboteurUpdate) this.callbacks.onSaboteurUpdate(msg.state);
        break;

      case 'OBSTACLE_SPAWNED':
        if (this.callbacks.onObstacleSpawned) this.callbacks.onObstacleSpawned(msg.obstacle);
        break;

      case 'EXPLOSION':
        if (this.callbacks.onExplosion) this.callbacks.onExplosion(msg);
        break;

      case 'OBSTACLE_DESTROYED':
        if (this.callbacks.onObstacleDestroyed) this.callbacks.onObstacleDestroyed(msg.id);
        break;

      case 'RECON_SCAN':
        if (this.callbacks.onReconScan) this.callbacks.onReconScan(msg);
        break;

      case 'ROLE_ASSIGNED':
        this.role = msg.role;
        if (this.callbacks.onRoleAssigned) this.callbacks.onRoleAssigned(msg.role);
        break;

      case 'ROLE_ASSIGNMENT_FAILED':
        if (this.callbacks.onRoleAssignmentFailed) this.callbacks.onRoleAssignmentFailed(msg.message);
        break;

      case 'ROUND_STARTED':
        if (this.callbacks.onRoundStarted) this.callbacks.onRoundStarted(msg);
        break;

      case 'RETURN_TO_LOBBY':
        if (this.callbacks.onReturnToLobby) this.callbacks.onReturnToLobby(msg);
        break;

      case 'PLAYERS_UPDATED':
        if (this.callbacks.onPlayersUpdated) this.callbacks.onPlayersUpdated(msg.playerCounts);
        break;

      case 'POWERUP_COLLECTED':
        if (this.callbacks.onPowerupCollected) this.callbacks.onPowerupCollected(msg);
        break;

      case 'VOICE_SIGNAL':
        if (this.callbacks.onVoiceSignal) this.callbacks.onVoiceSignal(msg);
        break;

      case 'VOICE_STATUS':
        if (this.callbacks.onVoiceStatus) this.callbacks.onVoiceStatus(msg);
        break;

      case 'VOICE_PEER_LEFT':
        if (this.callbacks.onVoicePeerLeft) this.callbacks.onVoicePeerLeft(msg);
        break;
    }
  }

  send(data) {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(data));
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  sendPlayerMove(state) { this.send({ type: 'PLAYER_MOVE', state }); }
  attack() {
    this.attackSequence += 1;
    this.send({ type: 'KNIFE_ATTACK', attackId: this.attackSequence });
  }
  collectItem(id) { this.send({ type: 'PICKUP_ITEM', id }); }
  useAbility(ability) { this.send({ type: 'USE_ABILITY', ability }); }
  craftWeapon(recipeIndex) { this.send({ type: 'CRAFT_WEAPON', recipeIndex, recipeId: recipeIndex }); }
  channelAltarEssence() { this.send({ type: 'CHANNEL_ALTAR_ESSENCE' }); }
  equipWeapon(weaponId) { this.send({ type: 'EQUIP_WEAPON', weaponId }); }
  equipStick(stickId) { this.send({ type: 'EQUIP_STICK', stickId }); }
  setPowerSlot(slotIndex, powerId) { this.send({ type: 'SET_POWER_SLOT', slotIndex, powerId }); }
  usePowerSlot(slotIndex) { this.send({ type: 'USE_POWER_SLOT', slotIndex }); }
  deployTrap(trapType, position) { this.send({ type: 'DEPLOY_TRAP', trapType, position }); }
  castSpell(powerId, origin, direction) { this.send({ type: 'CAST_SPELL', powerId, origin, direction }); }
  fireWeapon(weaponId, origin, direction) {
    this.send({ type: 'WEAPON_FIRE', weaponId, origin, direction, fireId: Date.now() });
  }

  sendVoiceSignal(targetId, signal) {
    this.send({ type: 'VOICE_SIGNAL', targetId, signal });
  }

  sendVoiceStatus(isSpeaking, isMuted, isDeafened = false) {
    this.send({ type: 'VOICE_STATUS', isSpeaking, isMuted, isDeafened });
  }

  sendRunnerMove(state) {
    this.send({ type: 'RUNNER_MOVE', state });
  }

  sendSaboteurMove(state) {
    this.send({ type: 'SABOTEUR_MOVE', state });
  }

  sendPlaceObstacle(obstacleType, position, rotation) {
    this.send({
      type: 'PLACE_OBSTACLE',
      obstacleType,
      position: { x: position.x, y: position.y, z: position.z },
      rotation: { x: rotation.x, y: rotation.y, z: rotation.z }
    });
  }

  sendExplosion(position, radius, knockback) {
    this.send({
      type: 'EXPLOSION',
      position: { x: position.x, y: position.y, z: position.z },
      radius,
      knockback
    });
  }

  sendObstacleDestroyed(id) {
    this.send({
      type: 'OBSTACLE_DESTROYED',
      id
    });
  }

  sendReconScan(origin) {
    this.send({
      type: 'RECON_SCAN',
      origin: { x: origin.x, y: origin.y, z: origin.z }
    });
  }

  sendPowerupCollect(id, powerupType, role) {
    this.send({
      type: 'POWERUP_COLLECTED',
      id,
      powerupType,
      role
    });
  }

  requestRestart() {
    this.send({ type: 'REQUEST_RESTART' });
  }

  requestRole(role) {
    return this.send({ type: 'REQUEST_ROLE', role });
  }

  returnToLobby() {
    return this.send({ type: 'RETURN_TO_LOBBY' });
  }
}
