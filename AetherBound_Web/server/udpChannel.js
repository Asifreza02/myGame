// Server-side WebRTC DataChannel (UDP/DTLS/SCTP) transport via node-datachannel.
// Allows browsers to exchange high-frequency unreliable/unordered game packets over real UDP
// while keeping WebSocket for signaling and reliable events.

let nodeDataChannel = null;
let loadAttempted = false;
let cleanupRegistered = false;

export async function loadNodeDataChannel() {
  if (loadAttempted) return nodeDataChannel;
  loadAttempted = true;
  try {
    const mod = await import('node-datachannel');
    nodeDataChannel = mod.default || mod;
    if (typeof nodeDataChannel.preload === 'function') {
      nodeDataChannel.preload();
    }
    if (!cleanupRegistered && typeof nodeDataChannel.cleanup === 'function') {
      cleanupRegistered = true;
      const cleanup = () => {
        try { nodeDataChannel.cleanup(); } catch (_) {}
      };
      process.once('exit', cleanup);
    }
    return nodeDataChannel;
  } catch (err) {
    console.warn('[UDP] node-datachannel unavailable; falling back to WebSocket transport:', err?.message || err);
    return null;
  }
}

export function isUdpAvailable() {
  return Boolean(nodeDataChannel?.PeerConnection);
}

export function parseIceServers() {
  const raw = process.env.RTC_ICE_SERVERS;
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed
        .map((entry) => (typeof entry === 'string' ? entry : entry?.urls))
        .flat()
        .filter((u) => typeof u === 'string' && u.length > 0);
    }
  } catch (_) {
    // Allow comma-separated STUN/TURN URLs
    return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export class ServerUdpPeer {
  constructor({ peerId, iceServers = parseIceServers(), onMessage, onOpen, onClose, onSignal }) {
    this.peerId = peerId;
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onSignal = onSignal;
    this.pc = null;
    this.dc = null;
    this.closed = false;
    this.open = false;
    this.remoteDescSet = false;
    this.pendingCandidates = [];

    if (!nodeDataChannel?.PeerConnection) {
      throw new Error('node-datachannel is not loaded');
    }

    const config = {
      iceServers: Array.isArray(iceServers) ? iceServers : [],
    };
    const portBegin = Number.parseInt(process.env.UDP_PORT_MIN || '', 10);
    const portEnd = Number.parseInt(process.env.UDP_PORT_MAX || '', 10);
    if (Number.isInteger(portBegin) && Number.isInteger(portEnd) && portBegin > 0 && portEnd >= portBegin) {
      config.portRangeBegin = portBegin;
      config.portRangeEnd = portEnd;
    }

    const pc = new nodeDataChannel.PeerConnection(`ab-${peerId}`, config);
    this.pc = pc;

    pc.onLocalDescription((sdp, type) => {
      if (this.closed) return;
      const sdpType = type || 'answer';
      this.onSignal?.({ kind: sdpType, sdp, sdpType });
    });

    pc.onLocalCandidate((candidate, mid) => {
      if (this.closed || !candidate) return;
      this.onSignal?.({ kind: 'candidate', candidate, mid });
    });

    pc.onStateChange((state) => {
      if (this.closed) return;
      if (state === 'failed' || state === 'closed') {
        this.open = false;
        this.onClose?.();
      }
    });

    pc.onDataChannel((dc) => {
      if (this.closed) {
        try { dc.close(); } catch (_) {}
        return;
      }
      if (dc.getLabel() !== 'udp-fast') return;
      this.attachDataChannel(dc);
    });
  }

  attachDataChannel(dc) {
    if (this.dc && this.dc !== dc) {
      try { this.dc.close(); } catch (_) {}
    }
    this.dc = dc;

    dc.onOpen(() => {
      if (this.closed || this.dc !== dc) return;
      this.open = true;
      this.onOpen?.();
    });

    dc.onMessage((raw) => {
      if (this.closed || this.dc !== dc) return;
      try {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        const msg = JSON.parse(text);
        if (msg && typeof msg === 'object') {
          this.onMessage?.(msg);
        }
      } catch (_) {
        // Ignore malformed UDP datagrams safely
      }
    });

    dc.onClosed(() => {
      if (this.dc !== dc) return;
      this.open = false;
      this.dc = null;
      if (!this.closed) this.onClose?.();
    });

    dc.onError((err) => {
      if (!this.closed) {
        console.warn(`[UDP] DataChannel error (${this.peerId}):`, err);
      }
    });

    if (dc.isOpen()) {
      this.open = true;
      this.onOpen?.();
    }
  }

  handleSignal(signal) {
    if (this.closed || !this.pc || !signal) return;
    try {
      if (signal.kind === 'offer' || signal.type === 'offer') {
        if (!signal.sdp) return;
        this.pc.setRemoteDescription(signal.sdp, 'offer');
        this.remoteDescSet = true;
        // Flush candidates that arrived before SDP offer
        for (const c of this.pendingCandidates) {
          try { this.pc.addRemoteCandidate(c.candidate, c.mid); } catch (_) {}
        }
        this.pendingCandidates = [];
      } else if (signal.kind === 'candidate' && signal.candidate) {
        const mid = signal.mid ?? signal.sdpMid ?? '0';
        if (!this.remoteDescSet) {
          this.pendingCandidates.push({ candidate: signal.candidate, mid });
          return;
        }
        this.pc.addRemoteCandidate(signal.candidate, mid);
      }
    } catch (err) {
      console.warn(`[UDP] Signaling error (${this.peerId}):`, err?.message || err);
    }
  }

  isOpen() {
    if (this.closed || !this.dc) return false;
    try {
      return this.open && this.dc.isOpen();
    } catch (_) {
      return false;
    }
  }

  send(payload) {
    if (!this.isOpen()) return false;
    try {
      this.dc.sendMessage(typeof payload === 'string' ? payload : JSON.stringify(payload));
      return true;
    } catch (_) {
      return false;
    }
  }

  getRtt() {
    if (!this.pc || this.closed) return null;
    try {
      const rtt = this.pc.rtt();
      return Number.isFinite(rtt) && rtt >= 0 ? Math.round(rtt) : null;
    } catch (_) {
      return null;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.pendingCandidates = [];
    if (this.dc) {
      try { this.dc.close(); } catch (_) {}
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch (_) {}
      this.pc = null;
    }
  }
}
