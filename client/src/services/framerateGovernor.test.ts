import { describe, it, expect } from 'vitest';
import {
  FPS_CAP_AFTER_MS,
  FPS_RELEASE_AFTER_MS,
  FramerateGovernor,
  type FramerateSample,
} from './framerateGovernor';
import { BitrateController } from './bitrateController';

const bad = (now: number, over: Partial<FramerateSample> = {}): FramerateSample => ({
  now,
  atBitrateFloor: true,
  lossPercent: 12,
  rttMs: 80,
  ...over,
});
const good = (now: number): FramerateSample => ({ now, atBitrateFloor: false, lossPercent: 0, rttMs: 40 });

describe('FramerateGovernor', () => {
  it('não limita o FPS antes de congestionamento sustentado com o bitrate no piso', () => {
    const g = new FramerateGovernor();
    expect(g.onSample(bad(0))).toBe(false);
    expect(g.onSample(bad(FPS_CAP_AFTER_MS - 1))).toBe(false);
  });

  it('limita o FPS depois de congestionamento sustentado com o bitrate no piso', () => {
    const g = new FramerateGovernor();
    g.onSample(bad(0));
    expect(g.onSample(bad(FPS_CAP_AFTER_MS))).toBe(true);
  });

  it('não limita se o bitrate ainda tem folga para reduzir', () => {
    const g = new FramerateGovernor();
    g.onSample(bad(0, { atBitrateFloor: false }));
    expect(g.onSample(bad(FPS_CAP_AFTER_MS * 3, { atBitrateFloor: false }))).toBe(false);
  });

  it('uma amostra boa no meio reinicia a contagem do congestionamento', () => {
    const g = new FramerateGovernor();
    g.onSample(bad(0));
    g.onSample(good(5_000));
    g.onSample(bad(6_000));
    expect(g.onSample(bad(6_000 + FPS_CAP_AFTER_MS - 1))).toBe(false);
  });

  it('só devolve o FPS depois de rede saudável sustentada', () => {
    const g = new FramerateGovernor();
    g.onSample(bad(0));
    g.onSample(bad(FPS_CAP_AFTER_MS));
    const t = FPS_CAP_AFTER_MS + 1_000;
    expect(g.onSample(good(t))).toBe(true);
    expect(g.onSample(good(t + FPS_RELEASE_AFTER_MS - 1))).toBe(true);
    expect(g.onSample(good(t + FPS_RELEASE_AFTER_MS))).toBe(false);
  });

  it('uma amostra ruim durante a recuperação reinicia a contagem saudável', () => {
    const g = new FramerateGovernor();
    g.onSample(bad(0));
    g.onSample(bad(FPS_CAP_AFTER_MS));
    const t = FPS_CAP_AFTER_MS + 1_000;
    g.onSample(good(t));
    g.onSample(bad(t + 10_000));
    g.onSample(good(t + 11_000));
    expect(g.onSample(good(t + 11_000 + FPS_RELEASE_AFTER_MS - 1))).toBe(true);
  });

  it('ignora amostras inválidas mantendo o estado', () => {
    const g = new FramerateGovernor();
    g.onSample(bad(0));
    expect(g.onSample({ now: 20_000, atBitrateFloor: true, lossPercent: NaN, rttMs: 10 })).toBe(false);
    expect(g.onSample(bad(FPS_CAP_AFTER_MS))).toBe(true);
    expect(g.onSample({ now: 90_000, atBitrateFloor: false, lossPercent: -1, rttMs: 10 })).toBe(true);
  });
});

describe('BitrateController.isAtFloor', () => {
  it('é falso no alvo e verdadeiro depois de reduzir até o piso', () => {
    const c = new BitrateController(8000);
    expect(c.isAtFloor()).toBe(false);
    for (let i = 0; i < 60 && !c.isAtFloor(); i++) c.onSample({ lossPercent: 12, rttMs: 50 });
    expect(c.isAtFloor()).toBe(true);
    expect(c.getCurrentBitrateBps()).toBe(2_000_000);
  });
});
