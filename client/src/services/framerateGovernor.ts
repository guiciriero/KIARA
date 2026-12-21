/**
 * framerateGovernor.ts
 *
 * Último recurso de um espectador com rede ruim: quando o bitrate já está no piso e a rede
 * continua congestionada, limita o FPS a 30 para cada quadro receber o dobro de bits.
 * Só age depois de congestionamento sustentado (com o bitrate no piso) e só volta ao FPS
 * configurado depois de rede saudável sustentada, para não oscilar entre 30 e 60.
 */

import { isCongestedSample, isHealthySample } from './bitrateController';

/** Congestionamento (com bitrate no piso) por este tempo antes de limitar o FPS */
export const FPS_CAP_AFTER_MS = 10_000;
/** Rede saudável por este tempo antes de devolver o FPS configurado */
export const FPS_RELEASE_AFTER_MS = 30_000;
/** Teto de FPS enquanto limitado */
export const CAPPED_FPS = 30;

export interface FramerateSample {
  now: number;
  atBitrateFloor: boolean;
  lossPercent: number;
  rttMs: number;
}

export class FramerateGovernor {
  private capped = false;
  private congestedSince: number | null = null;
  private healthySince: number | null = null;

  /** Processa uma amostra e devolve se o FPS está limitado. Amostras inválidas mantêm o estado. */
  onSample({ now, atBitrateFloor, lossPercent, rttMs }: FramerateSample): boolean {
    if (!Number.isFinite(lossPercent) || !Number.isFinite(rttMs) || lossPercent < 0 || rttMs < 0) {
      return this.capped;
    }

    if (this.capped) {
      if (isHealthySample(lossPercent, rttMs)) {
        this.healthySince ??= now;
        if (now - this.healthySince >= FPS_RELEASE_AFTER_MS) {
          this.capped = false;
          this.healthySince = null;
        }
      } else {
        this.healthySince = null;
      }
    } else if (atBitrateFloor && isCongestedSample(lossPercent, rttMs)) {
      this.congestedSince ??= now;
      if (now - this.congestedSince >= FPS_CAP_AFTER_MS) {
        this.capped = true;
        this.congestedSince = null;
      }
    } else {
      this.congestedSince = null;
    }

    return this.capped;
  }
}
