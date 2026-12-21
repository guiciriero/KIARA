/**
 * Gerenciador de salas de compartilhamento KIARA.
 * Responsável por criar, buscar, atualizar e remover salas em memória.
 */

import {
  createHash,
  randomInt,
  randomBytes,
  randomUUID,
  scrypt as nodeScrypt,
  timingSafeEqual,
} from 'crypto';
import { promisify } from 'util';
import type { Room } from '@screen-share/shared';
import { logger } from '../utils/logger';
import { isValidRoomCode } from '../utils/validators';

const scryptRaw = promisify(nodeScrypt);

/** Máximo de hashes scrypt simultâneos (cada um usa ~16 MB e CPU; evita DoS por inundação de senhas) */
export const SCRYPT_MAX_CONCURRENCY = 4;

/** Máximo de hashes scrypt esperando vaga; acima disso o pedido é recusado (evita fila ilimitada na memória) */
export const SCRYPT_MAX_QUEUE = 128;

/** Limitador de concorrência com fila simples (FIFO); recusa novas tarefas quando a fila passa de `maxQueue` */
export function createLimiter(
  max: number,
  maxQueue = Infinity,
): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      if (queue.length >= maxQueue) throw new Error('fila de tarefas cheia');
      // O slot é repassado diretamente ao próximo da fila (active não cai), sem janela para furar o limite
      await new Promise<void>((resolve) => queue.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await task();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

const scryptLimit = createLimiter(SCRYPT_MAX_CONCURRENCY, SCRYPT_MAX_QUEUE);
const scryptAsync = (password: string, salt: Buffer, keylen: number): Promise<Buffer> =>
  scryptLimit(() => scryptRaw(password, salt, keylen) as Promise<Buffer>);

/** Hash sha256 do token do apresentador (só o hash é guardado na sala) */
function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export interface PendingViewer {
  viewerId: string;
  name: string;
  timeout: NodeJS.Timeout;
}

export interface ManagedRoom extends Room {
  passwordSalt?: Buffer;
  passwordHash?: Buffer;
  requireApproval: boolean;
  privacyMode: boolean;
  reactionsEnabled: boolean;
  /** Mídia cifrada de ponta a ponta no cliente; o servidor só guarda o indicador (nunca vê a chave) */
  e2ee: boolean;
  maxViewers: number;
  viewers: Set<string>;
  viewerNames: Map<string, string>;
  pendingViewers: Map<string, PendingViewer>;
  /** Set de socket IDs de co-apresentadores ativos */
  copresenters: Set<string>;
  /** sha256 do token do apresentador (para room:resume) */
  hostTokenHash: Buffer;
  /** IPs banidos pelo apresentador (até a sala fechar) */
  bannedIps: Set<string>;
  /** true enquanto o apresentador caiu e a sala aguarda a volta dele */
  hostInGrace: boolean;
  hostGraceTimer?: NodeJS.Timeout;
}

/** Resultado de createRoom: o token em claro só existe aqui (vai uma vez ao apresentador) */
export interface CreatedRoom {
  room: ManagedRoom;
  hostToken: string;
  /** true quando o código preferido foi pedido mas não pôde ser usado */
  codeChanged: boolean;
}

/** Tempo (ms) que a sala espera o apresentador voltar após uma queda; 0 = encerra na hora */
export function getHostGraceMs(): number {
  const envVal = process.env.HOST_GRACE_MS?.trim();
  if (!envVal || !/^\d+$/.test(envVal)) return 20_000;
  return Number.parseInt(envVal, 10);
}

export function getMaxViewersPerRoom(): number {
  const envVal = process.env.MAX_VIEWERS_PER_ROOM;
  if (!envVal) return 8;
  const parsed = parseInt(envVal, 10);
  if (isNaN(parsed) || parsed < 1 || parsed > 50) return 8;
  return parsed;
}

export function getRoomMaxHours(): number {
  const envVal = process.env.ROOM_MAX_HOURS;
  if (!envVal) return 12;
  const parsed = parseFloat(envVal);
  if (isNaN(parsed) || parsed <= 0) return 12;
  return parsed;
}

export function getJoinApprovalTimeoutMs(): number {
  const envVal = process.env.JOIN_APPROVAL_TIMEOUT_MS;
  if (!envVal) return 60_000;
  const parsed = parseInt(envVal, 10);
  if (isNaN(parsed) || parsed <= 0) return 60_000;
  return parsed;
}

export function getMaxPendingPerRoom(): number {
  const envVal = process.env.MAX_PENDING_PER_ROOM;
  if (!envVal) return 10;
  const parsed = parseInt(envVal, 10);
  if (isNaN(parsed) || parsed <= 0) return 10;
  return parsed;
}

export function getMaxRooms(): number {
  const envVal = process.env.MAX_ROOMS;
  if (!envVal) return 200;
  const parsed = parseInt(envVal, 10);
  if (isNaN(parsed) || parsed <= 0) return 200;
  return parsed;
}

export class RoomManager {
  private rooms: Map<string, ManagedRoom> = new Map();
  private codeIndex: Map<string, string> = new Map();

  /**
   * Gera um código de convite legível e único no formato de 12 caracteres.
   * Usa apenas letras maiúsculas e dígitos para evitar ambiguidade (sem I, O, 0, 1).
   * Limita a 100 tentativas para evitar loop infinito em caso de saturação.
   */
  private generateCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code: string;
    let attempts = 0;
    const maxAttempts = 100;

    do {
      if (attempts++ >= maxAttempts) {
        throw new Error('Não foi possível gerar um código de sala único.');
      }
      code = Array.from({ length: 12 }, () => chars[randomInt(chars.length)]).join('');
    } while (this.codeIndex.has(code));

    return code;
  }

  /** Cria uma nova sala e retorna o objeto ManagedRoom */
  async createRoom(
    hostId: string,
    options?: {
      password?: string;
      requireApproval?: boolean;
      privacyMode?: boolean;
      reactionsEnabled?: boolean;
      e2ee?: boolean;
      preferredCode?: string;
    },
  ): Promise<CreatedRoom> {
    if (this.rooms.size >= getMaxRooms()) {
      const err = new Error('Limite máximo de salas atingido.');
      (err as unknown as { code: string }).code = 'SERVER_BUSY';
      throw err;
    }

    const id = randomUUID();
    let code: string;
    const candidateCode =
      typeof options?.preferredCode === 'string'
        ? options.preferredCode.toUpperCase().trim()
        : undefined;

    let codeChanged = false;
    if (
      candidateCode &&
      isValidRoomCode(candidateCode) &&
      !this.codeIndex.has(candidateCode)
    ) {
      code = candidateCode;
    } else {
      code = this.generateCode();
      codeChanged = Boolean(candidateCode);
    }

    const hostToken = randomBytes(32).toString('base64url');

    const maxViewers = getMaxViewersPerRoom();

    let passwordSalt: Buffer | undefined;
    let passwordHash: Buffer | undefined;

    if (options?.password) {
      passwordSalt = randomBytes(16);
      passwordHash = (await scryptAsync(options.password, passwordSalt, 64)) as Buffer;
    }

    const room: ManagedRoom = {
      id,
      code,
      hostId,
      createdAt: Date.now(),
      get viewerCount() {
        return this.viewers.size;
      },
      set viewerCount(_val: number) {
        // Ignora atribuição direta para manter viewerCount estritamente viewers.size
      },
      isActive: true,
      requireApproval: Boolean(options?.requireApproval),
      privacyMode: Boolean(options?.privacyMode),
      reactionsEnabled: options?.reactionsEnabled !== false,
      e2ee: Boolean(options?.e2ee) && Boolean(passwordHash),
      maxViewers,
      passwordSalt,
      passwordHash,
      viewers: new Set<string>(),
      viewerNames: new Map<string, string>(),
      pendingViewers: new Map<string, PendingViewer>(),
      copresenters: new Set<string>(),
      hostTokenHash: hashToken(hostToken),
      bannedIps: new Set<string>(),
      hostInGrace: false,
    };

    this.rooms.set(id, room);
    this.codeIndex.set(code, id);

    const logHost = hostId.slice(0, 8);
    // SEGURANÇA: o código da sala é o segredo de convite — nunca vai para os logs.
    logger.info(`Sala criada: ${id} por ${logHost}`);
    return { room, hostToken, codeChanged };
  }

  /** Confere o token do apresentador (comparação em tempo constante sobre o hash) */
  verifyHostToken(room: ManagedRoom, token: string): boolean {
    return timingSafeEqual(hashToken(token), room.hostTokenHash);
  }

  /** Inicia o período de graça do apresentador; ao expirar chama `onExpire` (a sala continua aberta até lá) */
  startHostGrace(roomId: string, ms: number, onExpire: (room: ManagedRoom) => void): boolean {
    const room = this.rooms.get(roomId);
    if (!room || !room.isActive) return false;
    this.cancelHostGrace(roomId);
    room.hostInGrace = true;
    const timer = setTimeout(() => {
      room.hostGraceTimer = undefined;
      room.hostInGrace = false;
      onExpire(room);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    room.hostGraceTimer = timer;
    return true;
  }

  /** Cancela o período de graça (host voltou ou sala fechada) */
  cancelHostGrace(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
    room.hostGraceTimer = undefined;
    room.hostInGrace = false;
  }

  /** Busca sala por ID */
  getRoom(roomId: string): ManagedRoom | undefined {
    return this.rooms.get(roomId);
  }

  /** Busca sala pelo código de convite */
  getRoomByCode(code: string): ManagedRoom | undefined {
    const roomId = this.codeIndex.get(code.toUpperCase().trim());
    return roomId ? this.rooms.get(roomId) : undefined;
  }

  /** Verifica se a senha fornecida confere com o hash da sala */
  async verifyPassword(room: ManagedRoom, password?: string): Promise<boolean> {
    if (!room.passwordHash || !room.passwordSalt) {
      return true;
    }
    if (!password) {
      return false;
    }
    try {
      const derived = (await scryptAsync(password, room.passwordSalt, 64)) as Buffer;
      if (derived.length !== room.passwordHash.length) return false;
      return timingSafeEqual(derived, room.passwordHash);
    } catch {
      return false;
    }
  }

  /** Adiciona espectador aprovado à sala */
  addViewer(roomId: string, socketId: string, name?: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || !room.isActive) return false;

    // Remove de pendentes se estiver lá
    this.removePendingViewer(roomId, socketId);

    room.viewers.add(socketId);
    if (name) {
      room.viewerNames.set(socketId, name);
    }
    const logSocket = socketId.slice(0, 8);
    logger.debug(`Sala ${roomId}: espectador ${logSocket} entrou (total: ${room.viewers.size})`);
    return true;
  }

  /** Remove espectador da sala */
  removeViewer(roomId: string, socketId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;

    room.viewers.delete(socketId);
    room.viewerNames.delete(socketId);
    const logSocket = socketId.slice(0, 8);
    logger.debug(`Sala ${roomId}: espectador ${logSocket} saiu (total: ${room.viewers.size})`);
    return true;
  }

  /** Adiciona solicitação de entrada pendente */
  addPendingViewer(
    roomId: string,
    viewerId: string,
    name: string,
    onTimeout: () => void,
  ): boolean {
    const room = this.rooms.get(roomId);
    if (!room || !room.isActive) return false;

    if (room.pendingViewers.size >= getMaxPendingPerRoom()) {
      return false;
    }

    // Se já tinha timeout anterior, limpa
    const existing = room.pendingViewers.get(viewerId);
    if (existing) {
      clearTimeout(existing.timeout);
    }

    const timeout = setTimeout(onTimeout, getJoinApprovalTimeoutMs());
    if (typeof timeout.unref === 'function') {
      timeout.unref();
    }

    room.pendingViewers.set(viewerId, {
      viewerId,
      name,
      timeout,
    });

    return true;
  }

  /** Busca solicitação pendente */
  getPendingViewer(roomId: string, viewerId: string): PendingViewer | undefined {
    const room = this.rooms.get(roomId);
    return room?.pendingViewers.get(viewerId);
  }

  /** Remove solicitação pendente e limpa o timer */
  removePendingViewer(roomId: string, viewerId: string): PendingViewer | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;

    const pending = room.pendingViewers.get(viewerId);
    if (pending) {
      clearTimeout(pending.timeout);
      room.pendingViewers.delete(viewerId);
    }
    return pending;
  }

  /** Adiciona co-apresentador à sala (máx 1 por sala) */
  addCopresenter(roomId: string, socketId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || !room.isActive) return false;
    if (room.copresenters.size >= 1) return false;
    room.copresenters.add(socketId);
    const logSocket = socketId.slice(0, 8);
    logger.debug(`Sala ${roomId}: co-apresentador ${logSocket} adicionado`);
    return true;
  }

  /** Remove co-apresentador da sala */
  removeCopresenter(roomId: string, socketId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const removed = room.copresenters.delete(socketId);
    if (removed) {
      const logSocket = socketId.slice(0, 8);
      logger.debug(`Sala ${roomId}: co-apresentador ${logSocket} removido`);
    }
    return removed;
  }

  /** Verifica se o socket é co-apresentador da sala */
  isCopresenter(roomId: string, socketId: string): boolean {
    const room = this.rooms.get(roomId);
    return room ? room.copresenters.has(socketId) : false;
  }

  /** Encerra e remove uma sala, cancelando todos os timers pendentes */
  closeRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room) {
      room.isActive = false;
      if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = undefined;
      room.hostInGrace = false;
      for (const pending of room.pendingViewers.values()) {
        clearTimeout(pending.timeout);
      }
      room.pendingViewers.clear();
      room.viewers.clear();
      room.viewerNames.clear();
      room.copresenters.clear();

      this.codeIndex.delete(room.code);
      this.rooms.delete(roomId);
      logger.info(`Sala encerrada: ${roomId}`);
    }
  }

  /** Retorna todas as salas ativas */
  listRooms(): ManagedRoom[] {
    return Array.from(this.rooms.values());
  }

  /** Remove salas antigas que atingiram o limite de horas */
  pruneStaleRooms(onRoomExpired?: (room: ManagedRoom) => void): void {
    const maxHours = getRoomMaxHours();
    const cutoff = Date.now() - maxHours * 60 * 60 * 1000;

    for (const [id, room] of this.rooms.entries()) {
      if (room.createdAt < cutoff) {
        if (onRoomExpired) {
          onRoomExpired(room);
        }
        this.closeRoom(id);
        logger.warn(`Sala expirada removida: ${id} (criada há mais de ${maxHours}h)`);
      }
    }
  }

  /** Encerra todas as salas e limpa recursos */
  clear(): void {
    for (const id of Array.from(this.rooms.keys())) {
      this.closeRoom(id);
    }
  }
}
