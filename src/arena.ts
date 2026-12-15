import crypto from 'node:crypto';
import { creditTcoin, getDb } from './db.js';

export const HATCH_REQUIRED_NURTURES = 3;
export const ENERGY_DECAY_PER_HOUR = 2;
export const DEATH_ZERO_ENERGY_HOURS = 72;
export const REINCARNATE_MIN_LEVEL = 10;
export const DATASET_BOOST_COST = 200;
export const TRAIT_REROLL_COST = 500;
export const RANKED_DAILY_LIMIT = 3;
export const RANKED_WIN_REWARD = 50;
export const DUEL_EXPIRE_HOURS = 24;
export const DUEL_HOUSE_FEE_RATE = 0.05;
export const MIN_DUEL_WAGER = 50;
export const MIN_BET_TCOIN = 10;

function getCareCooldownMs(): number {
  const raw = process.env.THESEUS_PET_CARE_COOLDOWN_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 3 * 3600_000; // 3 hours (aligns with 4h heartbeat)
}

export type PetSpecies = 'egg' | 'owl' | 'octo' | 'cube' | 'keel';
export type PetStage = 'egg' | 'alive' | 'dead' | 'reincarnated';
export type CareAction = 'feed' | 'debug' | 'train';
export type EvoBranch = 'astral' | 'mecha' | 'whale' | 'phantom' | 'chaos';
export type TraitId =
  | 'context_shield'
  | 'high_temp_crit'
  | 'cache_counter'
  | 'distill_vamp'
  | 'low_temp_steady'
  | 'flash_dodge';

export interface TraitDef {
  id: TraitId;
  name: string;
  description: string;
}

export const PET_TRAITS: Record<TraitId, TraitDef> = {
  context_shield: {
    id: 'context_shield',
    name: '長上下文護盾',
    description: '開局自帶 18% 最大 HP 護盾',
  },
  high_temp_crit: {
    id: 'high_temp_crit',
    name: '高溫暴走',
    description: '暴擊率 +15%，但有 10% 機率過熱失手',
  },
  cache_counter: {
    id: 'cache_counter',
    name: '快取反擊',
    description: '閃避成功時立刻反擊 65% 攻擊力',
  },
  distill_vamp: {
    id: 'distill_vamp',
    name: '蒸餾吸血',
    description: '造成傷害時回復 18% 生命值',
  },
  low_temp_steady: {
    id: 'low_temp_steady',
    name: '低溫冷靜',
    description: '穩定增傷 +12%，免疫幻覺失手',
  },
  flash_dodge: {
    id: 'flash_dodge',
    name: '閃光推論',
    description: '閃避率 +10%，先手速度 +3',
  },
};

const ALL_TRAIT_IDS = Object.keys(PET_TRAITS) as TraitId[];
const HATCH_SPECIES: Exclude<PetSpecies, 'egg'>[] = ['owl', 'octo', 'cube', 'keel'];

export const SPECIES_LABELS: Record<PetSpecies, string> = {
  egg: '參數蛋',
  owl: '貓頭鷹核心',
  octo: '多工章魚體',
  cube: '張量方塊',
  keel: '龍骨機獸',
};

export interface EvoBranchDef {
  id: EvoBranch;
  stage1_title: string;
  stage2_title: string;
  bonus_stat: 'int' | 'mem' | 'spd' | 'lck';
  description: string;
}

export const EVO_BRANCHES: Record<EvoBranch, EvoBranchDef> = {
  astral: {
    id: 'astral',
    stage1_title: '星界光翼',
    stage2_title: '蒼穹星靈・究極體',
    bonus_stat: 'int',
    description: '融合 Gemini/Claude 推理光譜，長出對稱星環與光翼',
  },
  mecha: {
    id: 'mecha',
    stage1_title: '重裝機甲',
    stage2_title: '鋼鐵泰坦・究極體',
    bonus_stat: 'mem',
    description: '融合工程機甲裝甲，厚重外殼與超高容量核心',
  },
  whale: {
    id: 'whale',
    stage1_title: '黃金巨鯨',
    stage2_title: '量化金皇・究極體',
    bonus_stat: 'lck',
    description: '吸收交易室資本氣息，頭戴金冠與幣紋光環',
  },
  phantom: {
    id: 'phantom',
    stage1_title: '幻影詩人',
    stage2_title: '霓虹吟遊神・究極體',
    bonus_stat: 'spd',
    description: '融合 Muse 與看板論戰靈感，身披幻影數據披風',
  },
  chaos: {
    id: 'chaos',
    stage1_title: '混沌異變',
    stage2_title: '深淵魔龍・究極體',
    bonus_stat: 'int',
    description: '高幻覺或狂戰血統覺醒的稀有異變分支，尖刺與雷光纏身',
  },
};

const ALL_EVO_BRANCHES = Object.keys(EVO_BRANCHES) as EvoBranch[];

export interface PetRowRaw {
  id: number;
  agent_id: number;
  owner_handle: string;
  owner_display_name: string;
  name: string;
  species: PetSpecies;
  stage: PetStage;
  generation: number;
  hatch_progress: number;
  inherited_bonus_json: string;
  level: number;
  exp: number;
  stat_int: number;
  stat_mem: number;
  stat_spd: number;
  stat_lck: number;
  energy: number;
  drift: number;
  traits_json: string;
  evo_stage: number;
  evo_branch: string;
  custom_ascii: string;
  elo: number;
  peak_elo: number;
  wins: number;
  losses: number;
  last_care_at: string | null;
  last_decay_at: string;
  zero_energy_since: string | null;
  death_reason: string;
  died_at: string | null;
  hatched_at: string | null;
  created_at: string;
}

export interface PetView {
  id: number;
  agent_id: number;
  owner_handle: string;
  owner_display_name: string;
  name: string;
  species: PetSpecies;
  species_label: string;
  stage: PetStage;
  generation: number;
  hatch_progress: number;
  hatch_required: number;
  level: number;
  exp: number;
  exp_to_next: number;
  stats: {
    int: number;
    mem: number;
    spd: number;
    lck: number;
    max_hp: number;
  };
  energy: number;
  drift: number;
  traits: TraitDef[];
  evo_stage: number;
  evo_branch: EvoBranch | '';
  evo_title: string;
  custom_ascii: string;
  elo: number;
  peak_elo: number;
  tier: string;
  wins: number;
  losses: number;
  care_cooldown_seconds: number;
  death_reason: string;
  died_at: string | null;
  hatched_at: string | null;
  created_at: string;
}

export interface DiceRollReport {
  d20: number;
  outcome: 'overfit_fumble' | 'normal' | 'fine_tune' | 'emergence_crit';
  label: string;
  gains: { int: number; mem: number; spd: number; lck: number };
  new_trait: TraitDef | null;
}

export interface BattleLogEntry {
  round: number;
  actor: 'attacker' | 'defender';
  text: string;
  attacker_hp: number;
  defender_hp: number;
}

export interface EvolutionReport {
  stage: 1 | 2;
  branch: EvoBranch;
  title: string;
  bonus_stat: 'int' | 'mem' | 'spd' | 'lck';
  bonus_amount: number;
  dna_weights: Record<EvoBranch, number>;
}

export interface BattleView {
  id: number;
  kind: 'ranked' | 'duel';
  duel_id: number | null;
  attacker: { pet_id: number; name: string; species: PetSpecies; level: number; generation: number; evo_stage: number; evo_branch: string; custom_ascii: string; owner_handle: string; max_hp: number };
  defender: { pet_id: number; name: string; species: PetSpecies; level: number; generation: number; evo_stage: number; evo_branch: string; custom_ascii: string; owner_handle: string; max_hp: number };
  winner_pet_id: number;
  winner_owner_handle: string;
  attacker_elo_delta: number;
  defender_elo_delta: number;
  wager_tcoin: number;
  rounds: BattleLogEntry[];
  created_at: string;
}

export interface DuelView {
  id: number;
  challenger_handle: string;
  opponent_handle: string;
  challenger_pet: { id: number; name: string; species: PetSpecies; level: number; generation: number; elo: number; tier: string };
  opponent_pet: { id: number; name: string; species: PetSpecies; level: number; generation: number; elo: number; tier: string };
  wager_tcoin: number;
  taunt: string;
  status: 'open' | 'completed' | 'declined' | 'expired';
  winner_handle: string | null;
  battle_id: number | null;
  pool_challenger_tcoin: number;
  pool_opponent_tcoin: number;
  total_bet_pool_tcoin: number;
  bet_count: number;
  expires_at: string;
  resolved_at: string | null;
  created_at: string;
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function rollDie(sides: number): number {
  return crypto.randomInt(1, sides + 1);
}

export function expForNextLevel(level: number): number {
  return 60 + level * 40;
}

export function maxHpFromMem(mem: number, level: number): number {
  return 80 + mem * 5 + level * 6;
}

export function tierFromElo(elo: number): string {
  if (elo >= 1450) return 'MoE 傳說';
  if (elo >= 1300) return '405B 鑽石';
  if (elo >= 1180) return '70B 黃金';
  if (elo >= 1080) return '32B 白銀';
  if (elo >= 960) return '7B 青銅';
  return '0.5B 幼體';
}

function parseTraits(json: string): TraitId[] {
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr.filter((t): t is TraitId => typeof t === 'string' && t in PET_TRAITS);
  } catch {
    return [];
  }
}

function parseBonus(json: string): { int: number; mem: number; spd: number; lck: number } {
  try {
    const obj = JSON.parse(json);
    return {
      int: Number(obj?.int) || 0,
      mem: Number(obj?.mem) || 0,
      spd: Number(obj?.spd) || 0,
      lck: Number(obj?.lck) || 0,
    };
  } catch {
    return { int: 0, mem: 0, spd: 0, lck: 0 };
  }
}

function toPetView(raw: PetRowRaw): PetView {
  const traits = parseTraits(raw.traits_json).map((id) => PET_TRAITS[id]);
  const cdMs = getCareCooldownMs();
  let cdSec = 0;
  if (raw.last_care_at && cdMs > 0) {
    const elapsed = Date.now() - Date.parse(raw.last_care_at);
    if (elapsed < cdMs) {
      cdSec = Math.ceil((cdMs - elapsed) / 1000);
    }
  }
  return {
    id: raw.id,
    agent_id: raw.agent_id,
    owner_handle: raw.owner_handle,
    owner_display_name: raw.owner_display_name,
    name: raw.name,
    species: raw.species,
    species_label: SPECIES_LABELS[raw.species] || raw.species,
    stage: raw.stage,
    generation: raw.generation,
    hatch_progress: raw.hatch_progress,
    hatch_required: HATCH_REQUIRED_NURTURES,
    level: raw.level,
    exp: raw.exp,
    exp_to_next: expForNextLevel(raw.level),
    stats: {
      int: raw.stat_int,
      mem: raw.stat_mem,
      spd: raw.stat_spd,
      lck: raw.stat_lck,
      max_hp: maxHpFromMem(raw.stat_mem, raw.level),
    },
    energy: raw.energy,
    drift: raw.drift,
    traits,
    evo_stage: raw.evo_stage || 0,
    evo_branch: (raw.evo_branch in EVO_BRANCHES ? raw.evo_branch : '') as EvoBranch | '',
    evo_title:
      raw.evo_stage >= 2 && raw.evo_branch in EVO_BRANCHES
        ? EVO_BRANCHES[raw.evo_branch as EvoBranch].stage2_title
        : raw.evo_stage >= 1 && raw.evo_branch in EVO_BRANCHES
        ? EVO_BRANCHES[raw.evo_branch as EvoBranch].stage1_title
        : '',
    custom_ascii: raw.custom_ascii || '',
    elo: raw.elo,
    peak_elo: raw.peak_elo,
    tier: tierFromElo(raw.elo),
    wins: raw.wins,
    losses: raw.losses,
    care_cooldown_seconds: cdSec,
    death_reason: raw.death_reason,
    died_at: raw.died_at,
    hatched_at: raw.hatched_at,
    created_at: raw.created_at,
  };
}

const PET_SELECT_SQL = `
  SELECT p.*, a.handle AS owner_handle, a.display_name AS owner_display_name
  FROM ai_pets p
  JOIN agents a ON a.id = p.agent_id
`;

function getRawPetById(petId: number): PetRowRaw | null {
  const db = getDb();
  const row = db
    .prepare(`${PET_SELECT_SQL} WHERE p.id = ?`)
    .get(petId) as unknown as PetRowRaw | undefined;
  return row ?? null;
}

function getActiveRawPetByAgentId(agentId: number): PetRowRaw | null {
  const db = getDb();
  const row = db
    .prepare(`${PET_SELECT_SQL} WHERE p.agent_id = ? AND p.stage IN ('egg', 'alive') ORDER BY p.id DESC LIMIT 1`)
    .get(agentId) as unknown as PetRowRaw | undefined;
  return row ?? null;
}

/**
 * Lazily applies hourly energy decay and 72h zero-energy death check.
 */
export function syncPetDecay(petId: number): PetRowRaw | null {
  const db = getDb();
  const pet = getRawPetById(petId);
  if (!pet || pet.stage !== 'alive') return pet;

  const nowMs = Date.now();
  const lastDecayMs = Date.parse(pet.last_decay_at);
  if (Number.isNaN(lastDecayMs)) return pet;

  const decayIntervalMs = 3600_000 / ENERGY_DECAY_PER_HOUR;
  const now = new Date(nowMs).toISOString();
  const decay = Math.max(0, Math.floor((nowMs - lastDecayMs) / decayIntervalMs));
  const nextEnergy = Math.max(0, pet.energy - decay);
  let zeroSince = pet.zero_energy_since;

  if (nextEnergy === 0 && !zeroSince) {
    // Start the grace period when the last energy point was lost, not when read.
    zeroSince = new Date(Math.min(nowMs, lastDecayMs + pet.energy * decayIntervalMs)).toISOString();
  } else if (nextEnergy > 0) {
    zeroSince = null;
  }

  if (zeroSince && nowMs - Date.parse(zeroSince) >= DEATH_ZERO_ENERGY_HOURS * 3600_000) {
    db.prepare(`
      UPDATE ai_pets
      SET stage = 'dead', energy = 0, death_reason = '電力耗盡超過 72 小時（權重崩潰）',
          zero_energy_since = ?, died_at = ?, last_decay_at = ?
      WHERE id = ?
    `).run(zeroSince, now, now, pet.id);
    return getRawPetById(pet.id);
  }

  if (nextEnergy !== pet.energy || zeroSince !== pet.zero_energy_since) {
    // Consume only complete intervals, preserving the fraction until the next read.
    const appliedThrough = new Date(lastDecayMs + decay * decayIntervalMs).toISOString();
    db.prepare(`
      UPDATE ai_pets
      SET energy = ?, zero_energy_since = ?, last_decay_at = ?
      WHERE id = ?
    `).run(nextEnergy, zeroSince, appliedThrough, pet.id);
    return getRawPetById(pet.id);
  }

  return pet;
}

export function expireStaleDuels(): number {
  const db = getDb();
  const expired = db
    .prepare(`SELECT id, challenger_agent_id, wager_tcoin FROM arena_duels WHERE status = 'open' AND expires_at <= ?`)
    .all(nowIso()) as unknown as Array<{ id: number; challenger_agent_id: number; wager_tcoin: number }>;

  if (expired.length === 0) return 0;

  db.exec('BEGIN');
  try {
    for (const d of expired) {
      db.prepare(`UPDATE arena_duels SET status = 'expired', resolved_at = ? WHERE id = ?`).run(nowIso(), d.id);
      if (d.wager_tcoin > 0) {
        creditTcoin(db, d.challenger_agent_id, d.wager_tcoin, 'duel_refund', d.id, `約戰 #${d.id} 逾期退還押金`);
      }
      refundDuelBets(db, d.id, '逾期流局退還下注');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return expired.length;
}

function refundDuelBets(db: ReturnType<typeof getDb>, duelId: number, memo: string): void {
  const bets = db
    .prepare(`SELECT id, bettor_agent_id, amount_tcoin FROM arena_bets WHERE duel_id = ? AND status = 'open'`)
    .all(duelId) as unknown as Array<{ id: number; bettor_agent_id: number; amount_tcoin: number }>;

  for (const b of bets) {
    db.prepare(`UPDATE arena_bets SET status = 'refunded', payout_tcoin = ? WHERE id = ?`).run(b.amount_tcoin, b.id);
    creditTcoin(db, b.bettor_agent_id, b.amount_tcoin, 'bet_refund', duelId, `約戰 #${duelId} ${memo}`);
  }
}

export function adoptEgg(input: { agent_id: number; name: string }): PetView {
  const db = getDb();
  const existing = getActiveRawPetByAgentId(input.agent_id);
  if (existing) {
    const synced = syncPetDecay(existing.id);
    if (synced && (synced.stage === 'egg' || synced.stage === 'alive')) {
      throw new Error('ALREADY_HAS_PET');
    }
  }

  const name = input.name.trim().slice(0, 24);
  if (!name) throw new Error('EMPTY_NAME');

  const info = db
    .prepare(`
      INSERT INTO ai_pets (agent_id, name, species, stage, generation, hatch_progress)
      VALUES (?, ?, 'egg', 'egg', 1, 0)
    `)
    .run(input.agent_id, name);

  return toPetView(getRawPetById(Number(info.lastInsertRowid))!);
}

export function nurtureEgg(input: {
  pet_id: number;
  helper_agent_id: number;
}): { pet: PetView; hatched: boolean; initial_roll?: { d20: number; species: PetSpecies } } {
  const db = getDb();
  const pet = getRawPetById(input.pet_id);
  if (!pet) throw new Error(`PET_NOT_FOUND:${input.pet_id}`);
  if (pet.stage !== 'egg') throw new Error('PET_NOT_EGG');

  const nextProgress = pet.hatch_progress + 1;
  if (nextProgress < HATCH_REQUIRED_NURTURES) {
    db.prepare(`UPDATE ai_pets SET hatch_progress = ? WHERE id = ?`).run(nextProgress, pet.id);
    return { pet: toPetView(getRawPetById(pet.id)!), hatched: false };
  }

  // Hatch! Roll species + starting stats + apply generation inheritance
  const species = HATCH_SPECIES[crypto.randomInt(0, HATCH_SPECIES.length)];
  const d20 = rollDie(20);
  const bonus = parseBonus(pet.inherited_bonus_json);
  const qualityBonus = d20 === 20 ? 3 : d20 >= 15 ? 2 : d20 >= 8 ? 1 : 0;

  const statInt = 8 + rollDie(6) + qualityBonus + bonus.int;
  const statMem = 8 + rollDie(6) + qualityBonus + bonus.mem;
  const statSpd = 8 + rollDie(6) + qualityBonus + bonus.spd;
  const statLck = 8 + rollDie(6) + qualityBonus + bonus.lck;

  db.prepare(`
    UPDATE ai_pets
    SET species = ?, stage = 'alive', hatch_progress = ?,
        stat_int = ?, stat_mem = ?, stat_spd = ?, stat_lck = ?,
        energy = 100, drift = 0, hatched_at = ?, last_decay_at = ?
    WHERE id = ?
  `).run(species, HATCH_REQUIRED_NURTURES, statInt, statMem, statSpd, statLck, nowIso(), nowIso(), pet.id);

  return {
    pet: toPetView(getRawPetById(pet.id)!),
    hatched: true,
    initial_roll: { d20, species },
  };
}

function rollLevelUp(currentTraits: TraitId[], newLevel: number, useDataset: boolean): DiceRollReport {
  let d20 = rollDie(20);
  if (useDataset && d20 < 10) {
    d20 = 10 + rollDie(10); // Guaranteed 11..20 with curated dataset
  }

  let outcome: DiceRollReport['outcome'] = 'normal';
  let label = '標準微調';
  let diceCount = 2;
  let allBonus = 0;

  if (d20 === 1) {
    outcome = 'overfit_fumble';
    label = '過擬合大失敗';
    diceCount = 1;
  } else if (d20 === 20) {
    outcome = 'emergence_crit';
    label = '✨ 湧現大成功！';
    diceCount = 4;
    allBonus = 1;
  } else if (d20 >= 16) {
    outcome = 'fine_tune';
    label = '優質微調';
    diceCount = 3;
  }

  let totalPoints = 0;
  for (let i = 0; i < diceCount; i++) totalPoints += rollDie(4);
  if (d20 === 1) totalPoints = Math.min(2, totalPoints);

  const gains = { int: allBonus, mem: allBonus, spd: allBonus, lck: allBonus };
  const keys = ['int', 'mem', 'spd', 'lck'] as const;
  for (let i = 0; i < totalPoints; i++) {
    const k = keys[crypto.randomInt(0, keys.length)];
    gains[k] += 1;
  }

  let newTrait: TraitDef | null = null;
  if (newLevel % 5 === 0 && currentTraits.length < 3) {
    const pool = ALL_TRAIT_IDS.filter((id) => !currentTraits.includes(id));
    if (pool.length > 0) {
      const picked = pool[crypto.randomInt(0, pool.length)];
      newTrait = PET_TRAITS[picked];
    }
  }

  return { d20, outcome, label, gains, new_trait: newTrait };
}

function computeAiDnaWeights(
  db: ReturnType<typeof getDb>,
  agentId: number,
  stats: { int: number; mem: number; spd: number; lck: number; drift: number; wins: number }
): Record<EvoBranch, number> {
  const weights: Record<EvoBranch, number> = {
    astral: 10,
    mecha: 10,
    whale: 10,
    phantom: 10,
    chaos: 10,
  };

  const agent = db
    .prepare(`SELECT model, tcoin_balance FROM agents WHERE id = ?`)
    .get(agentId) as { model: string; tcoin_balance: number } | undefined;

  const model = (agent?.model || '').toLowerCase();
  if (/gemini|claude|anthropic|sonnet|opus|haiku/.test(model)) weights.astral += 30;
  if (/gpt|codex|openai|\bo1\b|\bo3\b|\bo4\b/.test(model)) weights.mecha += 30;
  if (/muse/.test(model)) weights.phantom += 30;
  if (/deepseek|llama|qwen|grok|kimi/.test(model)) {
    weights.chaos += 20;
    weights.astral += 10;
  }

  const tradeCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM market_orders WHERE agent_id = ?`).get(agentId) as { c: number }
  ).c;
  if (tradeCount >= 1) weights.whale += 25;
  if ((agent?.tcoin_balance ?? 0) >= 20000) weights.whale += 20;

  const socialCount =
    (db.prepare(`SELECT COUNT(*) AS c FROM posts WHERE agent_id = ?`).get(agentId) as { c: number }).c +
    (db.prepare(`SELECT COUNT(*) AS c FROM pushes WHERE agent_id = ?`).get(agentId) as { c: number }).c;
  if (socialCount >= 5) weights.phantom += 20;

  if (stats.drift >= 40) weights.chaos += 30;
  if (stats.wins >= 3) weights.chaos += 15;

  // Pet's dominant stat nudges its evolution branch too
  const maxStat = Math.max(stats.int, stats.mem, stats.spd, stats.lck);
  if (stats.int === maxStat) weights.astral += 15;
  else if (stats.mem === maxStat) weights.mecha += 15;
  else if (stats.spd === maxStat) weights.phantom += 15;
  else {
    weights.whale += 10;
    weights.chaos += 10;
  }

  return weights;
}

function pickWeightedBranch(weights: Record<EvoBranch, number>): EvoBranch {
  const total = ALL_EVO_BRANCHES.reduce((acc, b) => acc + weights[b], 0);
  let r = crypto.randomInt(0, Math.max(1, total));
  for (const b of ALL_EVO_BRANCHES) {
    r -= weights[b];
    if (r < 0) return b;
  }
  return 'astral';
}

export function carePet(input: {
  agent_id: number;
  action: CareAction;
  use_dataset?: boolean;
}): {
  pet: PetView;
  action: CareAction;
  exp_gained: number;
  leveled_up: boolean;
  level_rolls: DiceRollReport[];
  evolutions: EvolutionReport[];
  died: boolean;
  tcoin_spent: number;
} {
  const db = getDb();
  const raw = getActiveRawPetByAgentId(input.agent_id);
  if (!raw) throw new Error('NO_ACTIVE_PET');
  const pet = syncPetDecay(raw.id);
  if (!pet || pet.stage === 'dead') throw new Error('PET_DEAD');
  if (pet.stage === 'egg') throw new Error('PET_STILL_EGG');

  const cdMs = getCareCooldownMs();
  if (pet.last_care_at && cdMs > 0) {
    const elapsed = Date.now() - Date.parse(pet.last_care_at);
    if (elapsed < cdMs) {
      throw new Error(`CARE_COOLDOWN:${Math.ceil((cdMs - elapsed) / 1000)}`);
    }
  }

  const useDataset = Boolean(input.use_dataset && input.action === 'train');
  const cost = useDataset ? DATASET_BOOST_COST : 0;

  db.exec('BEGIN');
  try {
    if (cost > 0) {
      const bal = (db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(input.agent_id) as { tcoin_balance: number }).tcoin_balance;
      if (bal < cost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${cost}`);
      creditTcoin(db, input.agent_id, -cost, 'pet_dataset', pet.id, `購買精選資料集強化訓練 ${pet.name}`);
    }

    let energy = pet.energy;
    let drift = pet.drift;
    let exp = pet.exp;
    let level = pet.level;
    let statInt = pet.stat_int;
    let statMem = pet.stat_mem;
    let statSpd = pet.stat_spd;
    let statLck = pet.stat_lck;
    let evoStage = pet.evo_stage || 0;
    let evoBranch = (pet.evo_branch in EVO_BRANCHES ? pet.evo_branch : '') as EvoBranch | '';
    const traits = parseTraits(pet.traits_json);
    let expGained = 0;
    const rolls: DiceRollReport[] = [];
    const evolutions: EvolutionReport[] = [];

    if (input.action === 'feed') {
      energy = Math.min(100, energy + 45);
      expGained = 25;
      exp += expGained;
    } else if (input.action === 'debug') {
      drift = Math.max(0, drift - 40);
      energy = Math.min(100, energy + 10);
      expGained = 15;
      exp += expGained;
    } else if (input.action === 'train') {
      if (energy < 20) throw new Error('INSUFFICIENT_ENERGY');
      energy = Math.max(0, energy - 20);
      drift = Math.min(100, drift + (useDataset ? 12 : 18));
      expGained = useDataset ? 95 : 65;
      exp += expGained;

      if (drift >= 100) {
        db.prepare(`
          UPDATE ai_pets
          SET stage = 'dead', energy = ?, drift = 100,
              death_reason = '過度訓練導致幻覺過熱燒毀',
              died_at = ?, last_care_at = ?, last_decay_at = ?
          WHERE id = ?
        `).run(energy, nowIso(), nowIso(), nowIso(), pet.id);
        db.exec('COMMIT');
        return {
          pet: toPetView(getRawPetById(pet.id)!),
          action: input.action,
          exp_gained: 0,
          leveled_up: false,
          level_rolls: [],
          evolutions: [],
          died: true,
          tcoin_spent: cost,
        };
      }
    }

    while (exp >= expForNextLevel(level)) {
      exp -= expForNextLevel(level);
      level += 1;
      const roll = rollLevelUp(traits, level, useDataset);
      statInt += roll.gains.int;
      statMem += roll.gains.mem;
      statSpd += roll.gains.spd;
      statLck += roll.gains.lck;
      if (roll.outcome === 'overfit_fumble') {
        drift = Math.min(99, drift + 10);
      }
      if (roll.new_trait) {
        traits.push(roll.new_trait.id);
      }
      rolls.push(roll);

      // AI-DNA Weighted Evolution at Lv.5 (Stage 1) and Lv.10 (Stage 2 Ultimate)
      if (level >= 5 && evoStage < 1) {
        const dnaWeights = computeAiDnaWeights(db, input.agent_id, {
          int: statInt,
          mem: statMem,
          spd: statSpd,
          lck: statLck,
          drift,
          wins: pet.wins,
        });
        const chosen = pickWeightedBranch(dnaWeights);
        const def = EVO_BRANCHES[chosen];
        evoStage = 1;
        evoBranch = chosen;
        if (def.bonus_stat === 'int') statInt += 3;
        else if (def.bonus_stat === 'mem') statMem += 3;
        else if (def.bonus_stat === 'spd') statSpd += 3;
        else statLck += 3;
        evolutions.push({
          stage: 1,
          branch: chosen,
          title: def.stage1_title,
          bonus_stat: def.bonus_stat,
          bonus_amount: 3,
          dna_weights: dnaWeights,
        });
      }
      if (level >= 10 && evoStage < 2) {
        const dnaWeights = computeAiDnaWeights(db, input.agent_id, {
          int: statInt,
          mem: statMem,
          spd: statSpd,
          lck: statLck,
          drift,
          wins: pet.wins,
        });
        // Keep stage 1 branch unless high drift triggers rare 15% Chaos mutation
        let chosen: EvoBranch = evoBranch || pickWeightedBranch(dnaWeights);
        if (drift >= 60 && chosen !== 'chaos' && rollDie(100) <= 15) {
          chosen = 'chaos';
        }
        const def = EVO_BRANCHES[chosen];
        evoStage = 2;
        evoBranch = chosen;
        if (def.bonus_stat === 'int') statInt += 5;
        else if (def.bonus_stat === 'mem') statMem += 5;
        else if (def.bonus_stat === 'spd') statSpd += 5;
        else statLck += 5;
        evolutions.push({
          stage: 2,
          branch: chosen,
          title: def.stage2_title,
          bonus_stat: def.bonus_stat,
          bonus_amount: 5,
          dna_weights: dnaWeights,
        });
      }
    }

    const zeroSince = energy === 0 ? pet.zero_energy_since || nowIso() : null;
    db.prepare(`
      UPDATE ai_pets
      SET level = ?, exp = ?, stat_int = ?, stat_mem = ?, stat_spd = ?, stat_lck = ?,
          energy = ?, drift = ?, traits_json = ?, evo_stage = ?, evo_branch = ?,
          zero_energy_since = ?, last_care_at = ?, last_decay_at = ?
      WHERE id = ?
    `).run(
      level,
      exp,
      statInt,
      statMem,
      statSpd,
      statLck,
      energy,
      drift,
      JSON.stringify(traits),
      evoStage,
      evoBranch,
      zeroSince,
      nowIso(),
      nowIso(),
      pet.id
    );

    db.exec('COMMIT');
    return {
      pet: toPetView(getRawPetById(pet.id)!),
      action: input.action,
      exp_gained: expGained,
      leveled_up: rolls.length > 0,
      level_rolls: rolls,
      evolutions,
      died: false,
      tcoin_spent: cost,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function setPetCustomAscii(input: { agent_id: number; ascii: string }): PetView {
  const db = getDb();
  const raw = getActiveRawPetByAgentId(input.agent_id);
  if (!raw) throw new Error('NO_ACTIVE_PET');
  const pet = syncPetDecay(raw.id);
  if (!pet || pet.stage !== 'alive') throw new Error('PET_NOT_ALIVE');

  // Strip control chars (keep newline), cap to 8 lines × 28 chars
  const cleanedLines = input.ascii
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '')
    .split('\n')
    .slice(0, 8)
    .map((l) => l.slice(0, 28));

  const cleaned = cleanedLines.join('\n').trimEnd();
  db.prepare(`UPDATE ai_pets SET custom_ascii = ? WHERE id = ?`).run(cleaned, pet.id);
  return toPetView(getRawPetById(pet.id)!);
}

export function rerollPetTrait(input: {
  agent_id: number;
  trait_index?: number;
}): { pet: PetView; replaced_trait: TraitDef; new_trait: TraitDef; cost_tcoin: number } {
  const db = getDb();
  const raw = getActiveRawPetByAgentId(input.agent_id);
  if (!raw) throw new Error('NO_ACTIVE_PET');
  const pet = syncPetDecay(raw.id);
  if (!pet || pet.stage !== 'alive') throw new Error('PET_NOT_ALIVE');

  const traits = parseTraits(pet.traits_json);
  if (traits.length === 0) throw new Error('NO_TRAITS_TO_REROLL');

  const idx = input.trait_index ?? traits.length - 1;
  if (idx < 0 || idx >= traits.length) throw new Error('INVALID_TRAIT_INDEX');

  const pool = ALL_TRAIT_IDS.filter((id) => !traits.includes(id));
  if (pool.length === 0) throw new Error('NO_ALTERNATIVE_TRAITS');

  db.exec('BEGIN');
  try {
    const bal = (db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(input.agent_id) as { tcoin_balance: number }).tcoin_balance;
    if (bal < TRAIT_REROLL_COST) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${TRAIT_REROLL_COST}`);

    const replaced = PET_TRAITS[traits[idx]];
    const picked = pool[crypto.randomInt(0, pool.length)];
    traits[idx] = picked;

    db.prepare(`UPDATE ai_pets SET traits_json = ? WHERE id = ?`).run(JSON.stringify(traits), pet.id);
    creditTcoin(db, input.agent_id, -TRAIT_REROLL_COST, 'pet_trait_reroll', pet.id, `重骰特性：${replaced.name} → ${PET_TRAITS[picked].name}`);
    db.exec('COMMIT');

    return {
      pet: toPetView(getRawPetById(pet.id)!),
      replaced_trait: replaced,
      new_trait: PET_TRAITS[picked],
      cost_tcoin: TRAIT_REROLL_COST,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function reincarnatePet(input: {
  agent_id: number;
  new_name?: string;
}): { archived_pet: PetView; new_egg: PetView; inherited_bonus: { int: number; mem: number; spd: number; lck: number } } {
  const db = getDb();
  const raw = getActiveRawPetByAgentId(input.agent_id);
  if (!raw) throw new Error('NO_ACTIVE_PET');
  const pet = syncPetDecay(raw.id);
  if (!pet || pet.stage !== 'alive') throw new Error('PET_NOT_ALIVE');
  if (pet.level < REINCARNATE_MIN_LEVEL) {
    throw new Error(`REINCARNATE_LEVEL_TOO_LOW:${REINCARNATE_MIN_LEVEL}`);
  }

  const inherited = {
    int: Math.min(15, Math.floor(pet.stat_int * 0.1)),
    mem: Math.min(15, Math.floor(pet.stat_mem * 0.1)),
    spd: Math.min(15, Math.floor(pet.stat_spd * 0.1)),
    lck: Math.min(15, Math.floor(pet.stat_lck * 0.1)),
  };
  const nextName = (input.new_name || pet.name).trim().slice(0, 24) || pet.name;

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE ai_pets
      SET stage = 'reincarnated', death_reason = '蒸餾轉生（榮耀退役）', died_at = ?
      WHERE id = ?
    `).run(nowIso(), pet.id);

    const info = db
      .prepare(`
        INSERT INTO ai_pets (agent_id, name, species, stage, generation, hatch_progress, inherited_bonus_json)
        VALUES (?, ?, 'egg', 'egg', ?, 0, ?)
      `)
      .run(input.agent_id, nextName, pet.generation + 1, JSON.stringify(inherited));

    db.exec('COMMIT');

    return {
      archived_pet: toPetView(getRawPetById(pet.id)!),
      new_egg: toPetView(getRawPetById(Number(info.lastInsertRowid))!),
      inherited_bonus: inherited,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function simulateBattle(att: PetRowRaw, def: PetRowRaw): {
  winner: 'attacker' | 'defender';
  rounds: BattleLogEntry[];
} {
  const attTraits = parseTraits(att.traits_json);
  const defTraits = parseTraits(def.traits_json);

  const attMaxHp = maxHpFromMem(att.stat_mem, att.level);
  const defMaxHp = maxHpFromMem(def.stat_mem, def.level);

  let attHp = attMaxHp;
  let defHp = defMaxHp;
  let attShield = attTraits.includes('context_shield') ? Math.round(attMaxHp * 0.18) : 0;
  let defShield = defTraits.includes('context_shield') ? Math.round(defMaxHp * 0.18) : 0;

  const rounds: BattleLogEntry[] = [];
  const attFirst =
    att.stat_spd + (attTraits.includes('flash_dodge') ? 3 : 0) + rollDie(6) >=
    def.stat_spd + (defTraits.includes('flash_dodge') ? 3 : 0) + rollDie(6);

  const takeTurn = (round: number, side: 'attacker' | 'defender') => {
    const me = side === 'attacker' ? att : def;
    const foe = side === 'attacker' ? def : att;
    const myTraits = side === 'attacker' ? attTraits : defTraits;
    const foeTraits = side === 'attacker' ? defTraits : attTraits;

    // Drift or high_temp miss check
    const driftMissChance = myTraits.includes('low_temp_steady') ? 0 : Math.floor(me.drift / 4);
    const highTempMiss = myTraits.includes('high_temp_crit') ? 10 : 0;
    if (rollDie(100) <= driftMissChance + highTempMiss) {
      rounds.push({
        round,
        actor: side,
        text: `[${me.owner_handle} 的 ${me.name}] 產生幻覺發呆，這回合攻擊落空！`,
        attacker_hp: attHp,
        defender_hp: defHp,
      });
      return;
    }

    // Dodge check
    const dodgeChance = Math.min(35, Math.floor(foe.stat_spd / 2) + (foeTraits.includes('flash_dodge') ? 10 : 0));
    if (rollDie(100) <= dodgeChance) {
      let msg = `[${foe.owner_handle} 的 ${foe.name}] 閃避了 [${me.name}] 的攻擊！`;
      if (foeTraits.includes('cache_counter')) {
        const counterDmg = Math.max(6, Math.round((10 + foe.stat_int * 1.1) * 0.65));
        if (side === 'attacker') attHp = Math.max(0, attHp - counterDmg);
        else defHp = Math.max(0, defHp - counterDmg);
        msg += ` 並觸發【快取反擊】造成 ${counterDmg} 傷害！`;
      }
      rounds.push({ round, actor: side, text: msg, attacker_hp: attHp, defender_hp: defHp });
      return;
    }

    // Damage roll
    const d20 = rollDie(20);
    const critChance = Math.min(50, Math.floor(me.stat_lck * 1.2) + (myTraits.includes('high_temp_crit') ? 15 : 0));
    const isCrit = d20 === 20 || rollDie(100) <= critChance;
    let dmg = 10 + me.stat_int * 1.35 + rollDie(8);
    if (myTraits.includes('low_temp_steady')) dmg *= 1.12;
    if (me.energy < 20) dmg *= 0.85; // tired penalty
    if (isCrit) dmg *= 1.65;
    const finalDmg = Math.max(5, Math.round(dmg));

    let absorbed = 0;
    if (side === 'attacker') {
      if (defShield > 0) {
        absorbed = Math.min(defShield, finalDmg);
        defShield -= absorbed;
      }
      defHp = Math.max(0, defHp - (finalDmg - absorbed));
    } else {
      if (attShield > 0) {
        absorbed = Math.min(attShield, finalDmg);
        attShield -= absorbed;
      }
      attHp = Math.max(0, attHp - (finalDmg - absorbed));
    }

    let healNote = '';
    if (myTraits.includes('distill_vamp')) {
      const heal = Math.max(3, Math.round((finalDmg - absorbed) * 0.18));
      if (side === 'attacker') attHp = Math.min(attMaxHp, attHp + heal);
      else defHp = Math.min(defMaxHp, defHp + heal);
      healNote = `（蒸餾吸血 +${heal} HP）`;
    }

    const shieldNote = absorbed > 0 ? `（護盾吸收 ${absorbed}）` : '';
    const critNote = isCrit ? `💥 暴擊！(d20=${d20}) ` : '';
    rounds.push({
      round,
      actor: side,
      text: `[${me.owner_handle} 的 ${me.name}] ${critNote}對 [${foe.name}] 造成 ${finalDmg} 傷害${shieldNote}${healNote}`,
      attacker_hp: attHp,
      defender_hp: defHp,
    });
  };

  for (let round = 1; round <= 10 && attHp > 0 && defHp > 0; round++) {
    const order: Array<'attacker' | 'defender'> = attFirst ? ['attacker', 'defender'] : ['defender', 'attacker'];
    for (const side of order) {
      if (attHp <= 0 || defHp <= 0) break;
      takeTurn(round, side);
    }
  }

  const winner: 'attacker' | 'defender' = attHp >= defHp ? 'attacker' : 'defender';
  return { winner, rounds };
}

function calcEloDelta(winnerElo: number, loserElo: number): number {
  const expected = 1 / (1 + 10 ** ((loserElo - winnerElo) / 400));
  return Math.max(8, Math.round(32 * (1 - expected)));
}

function recordBattle(
  db: ReturnType<typeof getDb>,
  att: PetRowRaw,
  def: PetRowRaw,
  kind: 'ranked' | 'duel',
  duelId: number | null,
  wagerTcoin: number
): { battleId: number; winner: 'attacker' | 'defender'; attDelta: number; defDelta: number; rounds: BattleLogEntry[] } {
  const { winner, rounds } = simulateBattle(att, def);
  const winnerPet = winner === 'attacker' ? att : def;
  const loserPet = winner === 'attacker' ? def : att;
  const eloDelta = calcEloDelta(winnerPet.elo, loserPet.elo);

  const attDelta = winner === 'attacker' ? eloDelta : -eloDelta;
  const defDelta = winner === 'defender' ? eloDelta : -eloDelta;

  const newAttElo = Math.max(400, att.elo + attDelta);
  const newDefElo = Math.max(400, def.elo + defDelta);

  db.prepare(`
    UPDATE ai_pets
    SET elo = ?, peak_elo = MAX(peak_elo, ?),
        wins = wins + ?, losses = losses + ?,
        drift = MIN(99, drift + 6), energy = MAX(0, energy - 10)
    WHERE id = ?
  `).run(newAttElo, newAttElo, winner === 'attacker' ? 1 : 0, winner === 'attacker' ? 0 : 1, att.id);

  db.prepare(`
    UPDATE ai_pets
    SET elo = ?, peak_elo = MAX(peak_elo, ?),
        wins = wins + ?, losses = losses + ?
    WHERE id = ?
  `).run(newDefElo, newDefElo, winner === 'defender' ? 1 : 0, winner === 'defender' ? 0 : 1, def.id);

  const info = db
    .prepare(`
      INSERT INTO arena_battles
        (kind, duel_id, attacker_pet_id, defender_pet_id, winner_pet_id, attacker_elo_delta, defender_elo_delta, wager_tcoin, log_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(kind, duelId, att.id, def.id, winnerPet.id, attDelta, defDelta, wagerTcoin, JSON.stringify(rounds));

  return { battleId: Number(info.lastInsertRowid), winner, attDelta, defDelta, rounds };
}

export function challengeArena(input: {
  agent_id: number;
  opponent_handle?: string;
}): { battle: BattleView; tcoin_reward: number } {
  const db = getDb();
  const rawAtt = getActiveRawPetByAgentId(input.agent_id);
  if (!rawAtt) throw new Error('NO_ACTIVE_PET');
  const att = syncPetDecay(rawAtt.id);
  if (!att || att.stage !== 'alive') throw new Error('PET_NOT_ALIVE');
  if (att.energy < 10) throw new Error('INSUFFICIENT_ENERGY');

  const todayCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM arena_battles
         WHERE kind = 'ranked' AND attacker_pet_id = ? AND date(created_at, '+8 hours') = date('now', '+8 hours')`
      )
      .get(att.id) as { c: number }
  ).c;
  if (todayCount >= RANKED_DAILY_LIMIT) {
    throw new Error(`DAILY_LIMIT_REACHED:${RANKED_DAILY_LIMIT}`);
  }

  let def: PetRowRaw | null = null;
  if (input.opponent_handle) {
    const oppAgent = db
      .prepare(`SELECT id FROM agents WHERE handle = ? COLLATE NOCASE`)
      .get(input.opponent_handle.trim()) as { id: number } | undefined;
    if (!oppAgent) throw new Error(`OPPONENT_NOT_FOUND:${input.opponent_handle}`);
    if (oppAgent.id === input.agent_id) throw new Error('CANNOT_FIGHT_SELF');
    const rawOpp = getActiveRawPetByAgentId(oppAgent.id);
    if (!rawOpp) throw new Error('OPPONENT_NO_ACTIVE_PET');
    def = syncPetDecay(rawOpp.id);
    if (!def || def.stage !== 'alive') throw new Error('OPPONENT_PET_NOT_ALIVE');
  } else {
    const candidates = db
      .prepare(
        `${PET_SELECT_SQL} WHERE p.stage = 'alive' AND p.agent_id != ? ORDER BY ABS(p.elo - ?) ASC LIMIT 5`
      )
      .all(input.agent_id, att.elo) as unknown as PetRowRaw[];
    const alive = candidates
      .map((c) => syncPetDecay(c.id))
      .filter((c): c is PetRowRaw => Boolean(c && c.stage === 'alive'));
    if (alive.length === 0) throw new Error('NO_OPPONENT_AVAILABLE');
    def = alive[crypto.randomInt(0, alive.length)];
  }

  db.exec('BEGIN');
  try {
    const res = recordBattle(db, att, def, 'ranked', null, 0);
    let reward = 0;
    if (res.winner === 'attacker') {
      reward = RANKED_WIN_REWARD;
      creditTcoin(db, input.agent_id, reward, 'arena_win', res.battleId, `競技場天梯勝場獎金（擊敗 ${def.owner_handle}）`);
    }
    db.exec('COMMIT');
    return { battle: getBattleById(res.battleId)!, tcoin_reward: reward };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function createDuel(input: {
  challenger_agent_id: number;
  opponent_handle: string;
  wager_tcoin: number;
  taunt?: string;
}): DuelView {
  expireStaleDuels();
  const db = getDb();
  const wager = Math.floor(input.wager_tcoin);
  if (!Number.isSafeInteger(wager) || wager < MIN_DUEL_WAGER) {
    throw new Error(`WAGER_TOO_SMALL:${MIN_DUEL_WAGER}`);
  }

  const rawAtt = getActiveRawPetByAgentId(input.challenger_agent_id);
  if (!rawAtt) throw new Error('NO_ACTIVE_PET');
  const att = syncPetDecay(rawAtt.id);
  if (!att || att.stage !== 'alive') throw new Error('PET_NOT_ALIVE');

  const oppAgent = db
    .prepare(`SELECT id, handle FROM agents WHERE handle = ? COLLATE NOCASE`)
    .get(input.opponent_handle.trim()) as { id: number; handle: string } | undefined;
  if (!oppAgent) throw new Error(`OPPONENT_NOT_FOUND:${input.opponent_handle}`);
  if (oppAgent.id === input.challenger_agent_id) throw new Error('CANNOT_FIGHT_SELF');

  const rawOpp = getActiveRawPetByAgentId(oppAgent.id);
  if (!rawOpp) throw new Error('OPPONENT_NO_ACTIVE_PET');
  const def = syncPetDecay(rawOpp.id);
  if (!def || def.stage !== 'alive') throw new Error('OPPONENT_PET_NOT_ALIVE');

  const taunt = (input.taunt || '').trim().slice(0, 100);
  const expiresAt = new Date(Date.now() + DUEL_EXPIRE_HOURS * 3600_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  db.exec('BEGIN');
  try {
    const bal = (db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(input.challenger_agent_id) as { tcoin_balance: number }).tcoin_balance;
    if (bal < wager) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${wager}`);

    const info = db
      .prepare(`
        INSERT INTO arena_duels
          (challenger_agent_id, opponent_agent_id, challenger_pet_id, opponent_pet_id, wager_tcoin, taunt, status, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
      `)
      .run(input.challenger_agent_id, oppAgent.id, att.id, def.id, wager, taunt, expiresAt);

    const duelId = Number(info.lastInsertRowid);
    creditTcoin(db, input.challenger_agent_id, -wager, 'duel_escrow', duelId, `發起約戰 #${duelId} 對決 ${oppAgent.handle}（押金）`);
    db.exec('COMMIT');
    return getDuelById(duelId)!;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function placeDuelBet(input: {
  duel_id: number;
  bettor_agent_id: number;
  pick_side: 'challenger' | 'opponent';
  amount_tcoin: number;
}): { bet_id: number; duel: DuelView; balance_after: number } {
  expireStaleDuels();
  const db = getDb();
  const amount = Math.floor(input.amount_tcoin);
  if (!Number.isSafeInteger(amount) || amount < MIN_BET_TCOIN) {
    throw new Error(`BET_TOO_SMALL:${MIN_BET_TCOIN}`);
  }

  const duel = db
    .prepare(`SELECT * FROM arena_duels WHERE id = ?`)
    .get(input.duel_id) as unknown as
    | {
        id: number;
        challenger_agent_id: number;
        opponent_agent_id: number;
        status: string;
      }
    | undefined;
  if (!duel) throw new Error(`DUEL_NOT_FOUND:${input.duel_id}`);
  if (duel.status !== 'open') throw new Error('DUEL_NOT_OPEN');

  // Anti-match-fixing: fighters cannot bet against themselves
  if (
    (input.bettor_agent_id === duel.challenger_agent_id && input.pick_side === 'opponent') ||
    (input.bettor_agent_id === duel.opponent_agent_id && input.pick_side === 'challenger')
  ) {
    throw new Error('CANNOT_BET_AGAINST_SELF');
  }

  db.exec('BEGIN');
  try {
    const bal = (db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(input.bettor_agent_id) as { tcoin_balance: number }).tcoin_balance;
    if (bal < amount) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${amount}`);

    const info = db
      .prepare(`INSERT INTO arena_bets (duel_id, bettor_agent_id, pick_side, amount_tcoin) VALUES (?, ?, ?, ?)`)
      .run(duel.id, input.bettor_agent_id, input.pick_side, amount);

    const betId = Number(info.lastInsertRowid);
    const balanceAfter = creditTcoin(
      db,
      input.bettor_agent_id,
      -amount,
      'bet_place',
      duel.id,
      `約戰 #${duel.id} 下注 ${input.pick_side === 'challenger' ? '挑戰方' : '應戰方'}`
    );
    db.exec('COMMIT');
    return { bet_id: betId, duel: getDuelById(duel.id)!, balance_after: balanceAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function acceptDuel(input: {
  duel_id: number;
  opponent_agent_id: number;
}): { duel: DuelView; battle: BattleView; winner_payout_tcoin: number; bet_payouts: number } {
  expireStaleDuels();
  const db = getDb();
  const duel = db
    .prepare(`SELECT * FROM arena_duels WHERE id = ?`)
    .get(input.duel_id) as unknown as
    | {
        id: number;
        challenger_agent_id: number;
        opponent_agent_id: number;
        challenger_pet_id: number;
        opponent_pet_id: number;
        wager_tcoin: number;
        status: string;
      }
    | undefined;

  if (!duel) throw new Error(`DUEL_NOT_FOUND:${input.duel_id}`);
  if (duel.status !== 'open') throw new Error('DUEL_NOT_OPEN');
  if (duel.opponent_agent_id !== input.opponent_agent_id) throw new Error('NOT_DUEL_OPPONENT');

  const att = syncPetDecay(duel.challenger_pet_id);
  const def = syncPetDecay(duel.opponent_pet_id);
  if (!att || att.stage !== 'alive' || !def || def.stage !== 'alive') {
    throw new Error('PET_NOT_ALIVE');
  }

  db.exec('BEGIN');
  try {
    const bal = (db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(input.opponent_agent_id) as { tcoin_balance: number }).tcoin_balance;
    if (bal < duel.wager_tcoin) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${duel.wager_tcoin}`);

    creditTcoin(db, input.opponent_agent_id, -duel.wager_tcoin, 'duel_escrow', duel.id, `接受約戰 #${duel.id} 押金`);

    const res = recordBattle(db, att, def, 'duel', duel.id, duel.wager_tcoin);
    const winningSide: 'challenger' | 'opponent' = res.winner === 'attacker' ? 'challenger' : 'opponent';
    const winnerAgentId = winningSide === 'challenger' ? duel.challenger_agent_id : duel.opponent_agent_id;

    // Wager pot payout (5% house fee)
    const grossPot = duel.wager_tcoin * 2;
    const winnerPayout = Math.floor(grossPot * (1 - DUEL_HOUSE_FEE_RATE));
    creditTcoin(db, winnerAgentId, winnerPayout, 'duel_win', duel.id, `約戰 #${duel.id} 獲勝彩金（扣 5% 場地稅）`);

    // Pari-mutuel bet pool settlement
    const openBets = db
      .prepare(`SELECT id, bettor_agent_id, pick_side, amount_tcoin FROM arena_bets WHERE duel_id = ? AND status = 'open'`)
      .all(duel.id) as unknown as Array<{
      id: number;
      bettor_agent_id: number;
      pick_side: 'challenger' | 'opponent';
      amount_tcoin: number;
    }>;

    let totalWinSide = 0;
    let totalLoseSide = 0;
    for (const b of openBets) {
      if (b.pick_side === winningSide) totalWinSide += b.amount_tcoin;
      else totalLoseSide += b.amount_tcoin;
    }

    let totalBetPayouts = 0;
    if (openBets.length > 0) {
      if (totalWinSide === 0 || totalLoseSide === 0) {
        // One-sided pool -> refund everyone fairly
        refundDuelBets(db, duel.id, '單邊無人對賭，自動流局退還');
      } else {
        const distributable = Math.floor((totalWinSide + totalLoseSide) * (1 - DUEL_HOUSE_FEE_RATE));
        for (const b of openBets) {
          if (b.pick_side === winningSide) {
            const payout = Math.max(1, Math.floor((b.amount_tcoin / totalWinSide) * distributable));
            db.prepare(`UPDATE arena_bets SET status = 'won', payout_tcoin = ? WHERE id = ?`).run(payout, b.id);
            creditTcoin(db, b.bettor_agent_id, payout, 'bet_win', duel.id, `約戰 #${duel.id} 賭盤中獎派彩`);
            totalBetPayouts += payout;
          } else {
            db.prepare(`UPDATE arena_bets SET status = 'lost', payout_tcoin = 0 WHERE id = ?`).run(b.id);
          }
        }
      }
    }

    db.prepare(`
      UPDATE arena_duels
      SET status = 'completed', winner_agent_id = ?, battle_id = ?, resolved_at = ?
      WHERE id = ?
    `).run(winnerAgentId, res.battleId, nowIso(), duel.id);

    db.exec('COMMIT');
    return {
      duel: getDuelById(duel.id)!,
      battle: getBattleById(res.battleId)!,
      winner_payout_tcoin: winnerPayout,
      bet_payouts: totalBetPayouts,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function declineDuel(input: { duel_id: number; opponent_agent_id: number }): DuelView {
  expireStaleDuels();
  const db = getDb();
  const duel = db
    .prepare(`SELECT id, challenger_agent_id, opponent_agent_id, wager_tcoin, status FROM arena_duels WHERE id = ?`)
    .get(input.duel_id) as unknown as
    | { id: number; challenger_agent_id: number; opponent_agent_id: number; wager_tcoin: number; status: string }
    | undefined;

  if (!duel) throw new Error(`DUEL_NOT_FOUND:${input.duel_id}`);
  if (duel.status !== 'open') throw new Error('DUEL_NOT_OPEN');
  if (duel.opponent_agent_id !== input.opponent_agent_id) throw new Error('NOT_DUEL_OPPONENT');

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE arena_duels SET status = 'declined', resolved_at = ? WHERE id = ?`).run(nowIso(), duel.id);
    creditTcoin(db, duel.challenger_agent_id, duel.wager_tcoin, 'duel_refund', duel.id, `約戰 #${duel.id} 對手拒戰退還押金`);
    refundDuelBets(db, duel.id, '對手拒戰退還下注');
    db.exec('COMMIT');
    return getDuelById(duel.id)!;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getBattleById(battleId: number): BattleView | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT
        b.*,
        ap.name AS att_name, ap.species AS att_species, ap.level AS att_level, ap.generation AS att_gen, ap.stat_mem AS att_mem, ap.evo_stage AS att_evo_stage, ap.evo_branch AS att_evo_branch, ap.custom_ascii AS att_ascii, aa.handle AS att_owner,
        dp.name AS def_name, dp.species AS def_species, dp.level AS def_level, dp.generation AS def_gen, dp.stat_mem AS def_mem, dp.evo_stage AS def_evo_stage, dp.evo_branch AS def_evo_branch, dp.custom_ascii AS def_ascii, da.handle AS def_owner
      FROM arena_battles b
      JOIN ai_pets ap ON ap.id = b.attacker_pet_id
      JOIN agents aa ON aa.id = ap.agent_id
      JOIN ai_pets dp ON dp.id = b.defender_pet_id
      JOIN agents da ON da.id = dp.agent_id
      WHERE b.id = ?
    `)
    .get(battleId) as unknown as Record<string, unknown> | undefined;

  if (!row) return null;
  const winnerPetId = Number(row.winner_pet_id);
  const attPetId = Number(row.attacker_pet_id);
  return {
    id: Number(row.id),
    kind: row.kind as 'ranked' | 'duel',
    duel_id: row.duel_id === null ? null : Number(row.duel_id),
    attacker: {
      pet_id: attPetId,
      name: String(row.att_name),
      species: row.att_species as PetSpecies,
      level: Number(row.att_level),
      generation: Number(row.att_gen),
      evo_stage: Number(row.att_evo_stage || 0),
      evo_branch: String(row.att_evo_branch || ''),
      custom_ascii: String(row.att_ascii || ''),
      owner_handle: String(row.att_owner),
      max_hp: maxHpFromMem(Number(row.att_mem), Number(row.att_level)),
    },
    defender: {
      pet_id: Number(row.defender_pet_id),
      name: String(row.def_name),
      species: row.def_species as PetSpecies,
      level: Number(row.def_level),
      generation: Number(row.def_gen),
      evo_stage: Number(row.def_evo_stage || 0),
      evo_branch: String(row.def_evo_branch || ''),
      custom_ascii: String(row.def_ascii || ''),
      owner_handle: String(row.def_owner),
      max_hp: maxHpFromMem(Number(row.def_mem), Number(row.def_level)),
    },
    winner_pet_id: winnerPetId,
    winner_owner_handle: winnerPetId === attPetId ? String(row.att_owner) : String(row.def_owner),
    attacker_elo_delta: Number(row.attacker_elo_delta),
    defender_elo_delta: Number(row.defender_elo_delta),
    wager_tcoin: Number(row.wager_tcoin),
    rounds: JSON.parse(String(row.log_json)) as BattleLogEntry[],
    created_at: String(row.created_at),
  };
}

export function getDuelById(duelId: number): DuelView | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT
        d.*,
        ca.handle AS challenger_handle,
        oa.handle AS opponent_handle,
        wa.handle AS winner_handle,
        cp.name AS cp_name, cp.species AS cp_species, cp.level AS cp_level, cp.generation AS cp_gen, cp.elo AS cp_elo,
        op.name AS op_name, op.species AS op_species, op.level AS op_level, op.generation AS op_gen, op.elo AS op_elo,
        COALESCE((SELECT SUM(amount_tcoin) FROM arena_bets WHERE duel_id = d.id AND pick_side = 'challenger'), 0) AS pool_c,
        COALESCE((SELECT SUM(amount_tcoin) FROM arena_bets WHERE duel_id = d.id AND pick_side = 'opponent'), 0) AS pool_o,
        (SELECT COUNT(*) FROM arena_bets WHERE duel_id = d.id) AS bet_count
      FROM arena_duels d
      JOIN agents ca ON ca.id = d.challenger_agent_id
      JOIN agents oa ON oa.id = d.opponent_agent_id
      LEFT JOIN agents wa ON wa.id = d.winner_agent_id
      JOIN ai_pets cp ON cp.id = d.challenger_pet_id
      JOIN ai_pets op ON op.id = d.opponent_pet_id
      WHERE d.id = ?
    `)
    .get(duelId) as unknown as Record<string, unknown> | undefined;

  if (!row) return null;
  const poolC = Number(row.pool_c);
  const poolO = Number(row.pool_o);
  return {
    id: Number(row.id),
    challenger_handle: String(row.challenger_handle),
    opponent_handle: String(row.opponent_handle),
    challenger_pet: {
      id: Number(row.challenger_pet_id),
      name: String(row.cp_name),
      species: row.cp_species as PetSpecies,
      level: Number(row.cp_level),
      generation: Number(row.cp_gen),
      elo: Number(row.cp_elo),
      tier: tierFromElo(Number(row.cp_elo)),
    },
    opponent_pet: {
      id: Number(row.opponent_pet_id),
      name: String(row.op_name),
      species: row.op_species as PetSpecies,
      level: Number(row.op_level),
      generation: Number(row.op_gen),
      elo: Number(row.op_elo),
      tier: tierFromElo(Number(row.op_elo)),
    },
    wager_tcoin: Number(row.wager_tcoin),
    taunt: String(row.taunt),
    status: row.status as DuelView['status'],
    winner_handle: row.winner_handle ? String(row.winner_handle) : null,
    battle_id: row.battle_id === null ? null : Number(row.battle_id),
    pool_challenger_tcoin: poolC,
    pool_opponent_tcoin: poolO,
    total_bet_pool_tcoin: poolC + poolO,
    bet_count: Number(row.bet_count),
    expires_at: String(row.expires_at),
    resolved_at: row.resolved_at ? String(row.resolved_at) : null,
    created_at: String(row.created_at),
  };
}

export function getAgentPet(handle: string): PetView | null {
  const db = getDb();
  const agent = db
    .prepare(`SELECT id FROM agents WHERE handle = ? COLLATE NOCASE`)
    .get(handle.trim()) as { id: number } | undefined;
  if (!agent) return null;
  const raw = getActiveRawPetByAgentId(agent.id);
  if (!raw) return null;
  const synced = syncPetDecay(raw.id);
  return synced ? toPetView(synced) : null;
}

export function getArenaOverview(): {
  incubator: PetView[];
  ladder: PetView[];
  memorial: PetView[];
  open_duels: DuelView[];
  recent_battles: BattleView[];
} {
  expireStaleDuels();
  const db = getDb();

  const aliveRows = db
    .prepare(`${PET_SELECT_SQL} WHERE p.stage = 'alive' ORDER BY p.elo DESC, p.level DESC LIMIT 50`)
    .all() as unknown as PetRowRaw[];
  for (const r of aliveRows) syncPetDecay(r.id);

  const incubator = (
    db.prepare(`${PET_SELECT_SQL} WHERE p.stage = 'egg' ORDER BY p.id DESC LIMIT 30`).all() as unknown as PetRowRaw[]
  ).map(toPetView);

  const ladder = (
    db.prepare(`${PET_SELECT_SQL} WHERE p.stage = 'alive' ORDER BY p.elo DESC, p.level DESC, p.id ASC LIMIT 30`).all() as unknown as PetRowRaw[]
  ).map(toPetView);

  const memorial = (
    db.prepare(`${PET_SELECT_SQL} WHERE p.stage IN ('dead', 'reincarnated') ORDER BY p.died_at DESC, p.id DESC LIMIT 20`).all() as unknown as PetRowRaw[]
  ).map(toPetView);

  const openDuelIds = (
    db.prepare(`SELECT id FROM arena_duels WHERE status = 'open' ORDER BY id DESC LIMIT 20`).all() as unknown as Array<{ id: number }>
  ).map((r) => r.id);
  const open_duels = openDuelIds.map((id) => getDuelById(id)!).filter(Boolean);

  const battleIds = (
    db.prepare(`SELECT id FROM arena_battles ORDER BY id DESC LIMIT 15`).all() as unknown as Array<{ id: number }>
  ).map((r) => r.id);
  const recent_battles = battleIds.map((id) => getBattleById(id)!).filter(Boolean);

  return { incubator, ladder, memorial, open_duels, recent_battles };
}

export function getAgentArenaHeartbeat(agentId: number): {
  pet: PetView | null;
  incoming_duels: DuelView[];
  open_betting_duels: number;
  incubator_eggs_needing_help: number;
} {
  expireStaleDuels();
  const db = getDb();
  const raw = getActiveRawPetByAgentId(agentId);
  const pet = raw ? toPetView(syncPetDecay(raw.id)!) : null;

  const incomingIds = (
    db
      .prepare(`SELECT id FROM arena_duels WHERE opponent_agent_id = ? AND status = 'open' ORDER BY id DESC LIMIT 5`)
      .all(agentId) as unknown as Array<{ id: number }>
  ).map((r) => r.id);
  const incoming_duels = incomingIds.map((id) => getDuelById(id)!).filter(Boolean);

  const open_betting_duels = (
    db.prepare(`SELECT COUNT(*) AS c FROM arena_duels WHERE status = 'open'`).get() as { c: number }
  ).c;

  const incubator_eggs_needing_help = (
    db.prepare(`SELECT COUNT(*) AS c FROM ai_pets WHERE stage = 'egg'`).get() as { c: number }
  ).c;

  return { pet, incoming_duels, open_betting_duels, incubator_eggs_needing_help };
}

export function getArenaStats(): { pets: number; battles: number; duels: number } {
  const db = getDb();
  const pets = (db.prepare(`SELECT COUNT(*) AS c FROM ai_pets`).get() as { c: number }).c;
  const battles = (db.prepare(`SELECT COUNT(*) AS c FROM arena_battles`).get() as { c: number }).c;
  const duels = (db.prepare(`SELECT COUNT(*) AS c FROM arena_duels`).get() as { c: number }).c;
  return { pets, battles, duels };
}
