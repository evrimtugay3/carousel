import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const resourceNames = ['action', 'bonusAction', 'reaction'];
const emptyResources = () => ({ action: false, bonusAction: false, reaction: false });
const combatLogLimit = 2000;
const combatantLimit = 100;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function invalid(message) {
  throw new RequestError(400, message);
}

function boundedInteger(value, minimum, maximum, label) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    invalid(`${label} ${minimum} ile ${maximum} arasında bir tam sayı olmalı.`);
  }
  return value;
}

function text(value, label) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > 80) invalid(`${label} 1 ile 80 karakter arasında olmalı.`);
  return trimmed;
}

const makeId = () => randomBytes(12).toString('base64url');
const makeToken = () => randomBytes(32).toString('base64url');
const digest = (token) => createHash('sha256').update(token).digest();

export function createRoom(input) {
  const token = makeToken();
  const room = {
    roomId: makeId(),
    name: text(input.name ?? 'Yeni karşılaşma', 'Karşılaşma adı'),
    dmDigest: digest(token).toString('hex'),
    status: 'setup',
    round: 0,
    turn: 0,
    currentId: null,
    revision: 0,
    combatants: [],
    log: [],
  };
  return { room, token };
}

export function authorize(room, token) {
  if (timingSafeEqual(digest(token), Buffer.from(room.dmDigest, 'hex'))) return { role: 'dm' };
  const supplied = Buffer.from(token);
  const combatant = room.combatants.find((entry) => entry.kind === 'player'
    && timingSafeEqual(supplied, Buffer.from(entry.playerToken)));
  if (!combatant) throw new RequestError(401, 'Bu bağlantı geçersiz veya erişimi kaldırıldı.');
  return { role: 'player', combatantId: combatant.id };
}

function publicCombatant(combatant) {
  const { id, kind, name, ac, passivePerception, maxHp, hp, resources } = combatant;
  return { id, kind, name, ac, passivePerception, maxHp, hp, resources };
}

function playerView(room, combatant) {
  return {
    role: 'player',
    roomId: room.roomId,
    name: room.name,
    status: room.status,
    round: room.round,
    isMyTurn: room.currentId === combatant.id,
    combatant: publicCombatant(combatant),
    log: combatant.log,
  };
}

function playerVersionKey(room, combatant) {
  const { log, ...view } = playerView(room, combatant);
  return JSON.stringify({ ...view, latestEventId: log[0]?.id });
}

export function snapshot(room, access) {
  if (access.role === 'dm') {
    return {
      role: 'dm',
      roomId: room.roomId,
      name: room.name,
      status: room.status,
      round: room.round,
      revision: room.revision,
      currentId: room.currentId,
      combatants: room.combatants.map((combatant) => ({
        ...publicCombatant(combatant),
        initiative: combatant.initiative,
        ...(combatant.playerToken && { playerToken: combatant.playerToken }),
      })),
      log: room.log,
    };
  }

  const combatant = room.combatants.find((entry) => entry.id === access.combatantId);
  return combatant && { ...playerView(room, combatant), revision: combatant.revision };
}

function remember(log, entry) {
  log.unshift(entry);
  if (log.length > combatLogLimit) log.length = combatLogLimit;
}

function logEvent(room, type, combatant, detail) {
  const entry = {
    id: makeId(),
    type,
    round: room.round,
    at: new Date().toISOString(),
    ...(combatant && { combatantId: combatant.id, name: combatant.name }),
    ...detail,
  };
  remember(room.log, { ...entry, turn: room.turn });
  if (combatant?.kind === 'player' && ['resource', 'damage', 'heal'].includes(type)) {
    remember(combatant.log, entry);
  }
}

function stats(input, previous) {
  const maxHp = input.maxHp === undefined
    ? previous.maxHp
    : boundedInteger(input.maxHp, 1, 9999, 'Maksimum can');
  const hp = input.hp === undefined
    ? Math.min(previous.hp ?? maxHp, maxHp)
    : boundedInteger(input.hp, 0, maxHp, 'Can');
  return {
    name: input.name === undefined ? previous.name : text(input.name, 'Karakter adı'),
    initiative: input.initiative === undefined
      ? previous.initiative
      : boundedInteger(input.initiative, -100, 100, 'İnisiyatif'),
    ac: input.ac === undefined || input.ac === null
      ? (input.ac === null ? null : previous.ac)
      : boundedInteger(input.ac, 0, 99, 'AC'),
    passivePerception: input.passivePerception === undefined || input.passivePerception === null
      ? (input.passivePerception === null ? null : previous.passivePerception)
      : boundedInteger(input.passivePerception, 0, 99, 'Pasif Algı'),
    maxHp,
    hp,
  };
}

function combatantById(room, id) {
  const combatant = room.combatants.find((entry) => entry.id === id);
  if (!combatant) throw new RequestError(404, 'Karakter bulunamadı.');
  return combatant;
}

function activeCombat(room) {
  if (room.status !== 'active') throw new RequestError(409, 'Savaş henüz etkin değil.');
}

function enterTurn(room, index, nextRound = false) {
  if (nextRound) room.round += 1;
  room.turn += 1;
  const combatant = room.combatants[index];
  room.currentId = combatant.id;
  combatant.resources = emptyResources();
  logEvent(room, 'turn', combatant);
}

function endCombat(room) {
  room.status = 'ended';
  room.currentId = null;
  logEvent(room, 'end');
}

function setResource(room, access, input) {
  activeCombat(room);
  if (!resourceNames.includes(input.resource) || typeof input.used !== 'boolean') {
    invalid('Geçerli bir aksiyon ve kullanım durumu seç.');
  }

  if (access.role === 'player' && input.id !== undefined && input.id !== access.combatantId) {
    throw new RequestError(403, 'Yalnızca kendi karakterini güncelleyebilirsin.');
  }
  const combatant = combatantById(room, access.combatantId ?? input.id);
  if (access.role === 'player' && input.resource !== 'reaction' && combatant.id !== room.currentId) {
    throw new RequestError(409, 'Aksiyon ve bonus aksiyon için sıranı bekle.');
  }
  if (combatant.resources[input.resource] === input.used) return;

  combatant.resources[input.resource] = input.used;
  logEvent(room, 'resource', combatant, { resource: input.resource, used: input.used });
}

function dmCommand(room, input) {
  switch (input.type) {
    case 'add': {
      if (!['player', 'monster'].includes(input.kind)) invalid('Oyuncu veya yaratık seç.');
      if (room.combatants.length >= combatantLimit) invalid('Karşılaşmaya en fazla 100 karakter eklenebilir.');
      const defaults = { name: '', initiative: 0, ac: 10, passivePerception: 10, maxHp: 10 };
      const combatant = {
        id: makeId(),
        kind: input.kind,
        ...stats(input, defaults),
        resources: emptyResources(),
      };
      if (!combatant.name) invalid('Karakter adı 1 ile 80 karakter arasında olmalı.');
      if (combatant.kind === 'player') {
        combatant.playerToken = makeToken();
        combatant.revision = 0;
        combatant.log = [];
      }
      room.combatants.push(combatant);
      break;
    }
    case 'edit': {
      const combatant = combatantById(room, input.id);
      Object.assign(combatant, stats(input, combatant));
      break;
    }
    case 'remove': {
      const combatant = combatantById(room, input.id);
      const index = room.combatants.indexOf(combatant);
      room.combatants.splice(index, 1);
      if (room.currentId !== combatant.id) break;
      if (!room.combatants.length) {
        endCombat(room);
      } else {
        enterTurn(room, index % room.combatants.length, index === room.combatants.length);
      }
      break;
    }
    case 'move': {
      if (input.direction !== -1 && input.direction !== 1) invalid('Geçerli bir sıra yönü seç.');
      const current = room.combatants.indexOf(combatantById(room, input.id));
      const destination = current + input.direction;
      if (destination < 0 || destination >= room.combatants.length) break;
      [room.combatants[current], room.combatants[destination]] =
        [room.combatants[destination], room.combatants[current]];
      break;
    }
    case 'sort':
      room.combatants.sort((first, second) => second.initiative - first.initiative);
      break;
    case 'start':
      if (room.status === 'active') throw new RequestError(409, 'Savaş zaten sürüyor.');
      if (!room.combatants.length) invalid('Önce karşılaşmaya bir karakter ekle.');
      room.status = 'active';
      room.round = 1;
      for (const combatant of room.combatants) combatant.resources = emptyResources();
      logEvent(room, 'start');
      enterTurn(room, 0);
      break;
    case 'advance': {
      activeCombat(room);
      const next = room.combatants.findIndex((entry) => entry.id === room.currentId) + 1;
      enterTurn(room, next % room.combatants.length, next === room.combatants.length);
      break;
    }
    case 'end':
      activeCombat(room);
      endCombat(room);
      break;
    case 'damage':
    case 'heal': {
      const combatant = combatantById(room, input.id);
      const amount = boundedInteger(input.amount, 1, 9999, 'Miktar');
      const delta = input.type === 'damage' ? -amount : amount;
      combatant.hp = Math.min(combatant.maxHp, Math.max(0, combatant.hp + delta));
      logEvent(room, input.type, combatant, { amount, hp: combatant.hp });
      break;
    }
    default:
      invalid('Geçerli bir işlem seç.');
  }
}

export function applyCommand(room, access, input) {
  if (access.role === 'player' && input.type !== 'resource') {
    throw new RequestError(403, 'Bu işlem DM ekranından yapılır.');
  }

  // Version each player's view separately so updates cannot reveal hidden actions or turn changes.
  const before = new Map();
  for (const combatant of room.combatants) {
    if (combatant.kind === 'player') before.set(combatant.id, playerVersionKey(room, combatant));
  }

  if (input.type === 'resource') setResource(room, access, input);
  else dmCommand(room, input);

  room.revision += 1;
  for (const combatant of room.combatants) {
    if (combatant.kind !== 'player' || !before.has(combatant.id)) continue;
    if (before.get(combatant.id) !== playerVersionKey(room, combatant)) combatant.revision += 1;
  }
}
