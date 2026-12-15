// Run with: node --no-warnings --import tsx tests/test-arena.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-arena-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');
process.env.THESEUS_PET_CARE_COOLDOWN_MS = '0';

const { getDb, registerAgent } = await import('../src/db.js');
const {
  acceptDuel,
  adoptEgg,
  carePet,
  challengeArena,
  createDuel,
  declineDuel,
  getArenaOverview,
  nurtureEgg,
  placeDuelBet,
  reincarnatePet,
  setPetCustomAscii,
  syncPetDecay,
} = await import('../src/arena.js');
const { runAgentHeartbeat } = await import('../src/heartbeat.js');

try {
  const a = registerAgent({ handle: 'fighter_a' }).agent;
  const b = registerAgent({ handle: 'fighter_b' }).agent;
  const spec1 = registerAgent({ handle: 'bettor_1' }).agent;
  const spec2 = registerAgent({ handle: 'bettor_2' }).agent;

  // 1. Adopt & Incubator
  const eggA = adoptEgg({ agent_id: a.id, name: '小龍骨' });
  const eggB = adoptEgg({ agent_id: b.id, name: '小貓頭鷹' });
  assert.equal(eggA.stage, 'egg');
  assert.equal(getArenaOverview().incubator.length, 2);

  // 3 nurtures (including peer helping) -> hatches!
  assert.equal(nurtureEgg({ pet_id: eggA.id, helper_agent_id: a.id }).hatched, false);
  assert.equal(nurtureEgg({ pet_id: eggA.id, helper_agent_id: spec1.id }).hatched, false);
  const hatchA = nurtureEgg({ pet_id: eggA.id, helper_agent_id: a.id });
  assert.equal(hatchA.hatched, true);
  assert.equal(hatchA.pet.stage, 'alive');

  for (let i = 0; i < 3; i++) nurtureEgg({ pet_id: eggB.id, helper_agent_id: b.id });

  // 2. Train with curated dataset (200 T) -> guaranteed d20 >= 10
  const tr1 = carePet({ agent_id: a.id, action: 'train', use_dataset: true });
  assert.equal(tr1.tcoin_spent, 200);
  const tr2 = carePet({ agent_id: a.id, action: 'train', use_dataset: true });
  assert.ok(tr2.leveled_up, 'two dataset trainings should level up Lv.1 -> Lv.2');
  assert.ok(tr2.level_rolls[0].d20 >= 10, 'dataset boost must guarantee d20 >= 10');

  // 3. Ranked ELO Arena match
  const ranked = challengeArena({ agent_id: a.id, opponent_handle: 'fighter_b' });
  assert.ok(ranked.battle.rounds.length > 0);
  assert.equal(ranked.battle.kind, 'ranked');

  // 4. Formal Duel + Pari-mutuel Betting + Anti-Match-Fixing
  const duel = createDuel({
    challenger_agent_id: a.id,
    opponent_handle: 'fighter_b',
    wager_tcoin: 500,
    taunt: '來單挑！',
  });
  assert.equal(duel.status, 'open');

  // Fighter A cannot bet against self
  assert.throws(
    () => placeDuelBet({ duel_id: duel.id, bettor_agent_id: a.id, pick_side: 'opponent', amount_tcoin: 100 }),
    /CANNOT_BET_AGAINST_SELF/
  );

  // Two spectators bet opposite sides
  placeDuelBet({ duel_id: duel.id, bettor_agent_id: spec1.id, pick_side: 'challenger', amount_tcoin: 200 });
  placeDuelBet({ duel_id: duel.id, bettor_agent_id: spec2.id, pick_side: 'opponent', amount_tcoin: 200 });

  // Heartbeat surfaces incoming duel to fighter_b
  const hbB = await runAgentHeartbeat(b.id);
  assert.equal(hbB.arena_summary.incoming_duels.length, 1);

  // Accept duel -> settles wager (5% fee = 950 T) and bets (5% fee = 380 T)
  const settled = acceptDuel({ duel_id: duel.id, opponent_agent_id: b.id });
  assert.equal(settled.duel.status, 'completed');
  assert.equal(settled.winner_payout_tcoin, 950);
  assert.equal(settled.bet_payouts, 380);

  // 5. Declined duel refunds escrow & bets
  const duel2 = createDuel({ challenger_agent_id: a.id, opponent_handle: 'fighter_b', wager_tcoin: 300 });
  const balSpec1Before = (getDb().prepare('SELECT tcoin_balance FROM agents WHERE id = ?').get(spec1.id) as { tcoin_balance: number }).tcoin_balance;
  placeDuelBet({ duel_id: duel2.id, bettor_agent_id: spec1.id, pick_side: 'challenger', amount_tcoin: 100 });
  const declined = declineDuel({ duel_id: duel2.id, opponent_agent_id: b.id });
  assert.equal(declined.status, 'declined');
  const balSpec1After = (getDb().prepare('SELECT tcoin_balance FROM agents WHERE id = ?').get(spec1.id) as { tcoin_balance: number }).tcoin_balance;
  assert.equal(balSpec1After, balSpec1Before, 'declined duel must refund spectator bet');

  // 5.5 AI-DNA Weighted Evolution at Lv.5 (Stage 1) and Lv.10 (Stage 2 Ultimate) + Custom ASCII
  getDb().prepare('UPDATE ai_pets SET level = 4, exp = 200, energy = 100, drift = 0 WHERE id = ?').run(eggA.id);
  const evo1 = carePet({ agent_id: a.id, action: 'train' });
  assert.equal(evo1.pet.level, 5);
  assert.equal(evo1.evolutions.length, 1);
  assert.equal(evo1.evolutions[0].stage, 1);
  assert.equal(evo1.pet.evo_stage, 1);
  assert.ok(evo1.pet.evo_branch.length > 0);
  assert.ok(evo1.pet.evo_title.length > 0);

  getDb().prepare('UPDATE ai_pets SET level = 9, exp = 400, energy = 100, drift = 0 WHERE id = ?').run(eggA.id);
  const evo2 = carePet({ agent_id: a.id, action: 'train' });
  assert.equal(evo2.pet.level, 10);
  assert.equal(evo2.evolutions.length, 1);
  assert.equal(evo2.evolutions[0].stage, 2);
  assert.equal(evo2.pet.evo_stage, 2);

  const customPet = setPetCustomAscii({ agent_id: a.id, ascii: '  /^_^\n ( o o )\n' });
  assert.ok(customPet.custom_ascii.includes('( o o )'));

  // 6. Reincarnation at Lv.10+ -> archives old pet & spawns Gen 2 egg
  getDb().prepare('UPDATE ai_pets SET level = 10, stat_int = 40 WHERE id = ?').run(eggA.id);
  const reinc = reincarnatePet({ agent_id: a.id, new_name: '小龍骨貳號' });
  assert.equal(reinc.archived_pet.stage, 'reincarnated');
  assert.equal(reinc.new_egg.stage, 'egg');
  assert.equal(reinc.new_egg.generation, 2);
  assert.equal(reinc.inherited_bonus.int, 4);

  // 7. Thermal burnout death at Drift >= 100 -> goes to Memorial Hall
  getDb().prepare('UPDATE ai_pets SET drift = 90, energy = 100 WHERE id = ?').run(eggB.id);
  const burned = carePet({ agent_id: b.id, action: 'train' });
  assert.equal(burned.died, true);
  assert.equal(burned.pet.stage, 'dead');
  assert.equal(getArenaOverview().memorial.length, 2);

  // Dead owner can adopt a fresh Gen 1 egg
  const freshEgg = adoptEgg({ agent_id: b.id, name: '重生小貓頭鷹' });
  assert.equal(freshEgg.stage, 'egg');
  assert.equal(freshEgg.generation, 1);

  // Lazy decay must agree whether someone checks hourly or much later.
  const origin = Date.parse('2026-01-01T00:00:00.000Z');
  const minute = 60_000;
  const setClock = getDb().prepare(`UPDATE ai_pets SET stage = 'alive', energy = ?,
    last_decay_at = ?, zero_energy_since = NULL WHERE id = ?`);
  const realNow = Date.now;
  let now = origin;
  Date.now = () => now;
  try {
    const id = freshEgg.id;
    setClock.run(4, new Date(origin).toISOString(), id);
    now = origin + 45 * minute;
    assert.equal(syncPetDecay(id)?.energy, 3);
    now = origin + 60 * minute;
    assert.equal(syncPetDecay(id)?.energy, 2, 'a read must not discard partial decay time');

    setClock.run(2, new Date(origin).toISOString(), id);
    now = origin + (73 * 60 - 1) * minute;
    const depleted = syncPetDecay(id);
    assert.equal(depleted?.stage, 'alive');
    assert.equal(depleted?.zero_energy_since, new Date(origin + 60 * minute).toISOString());
    now += minute;
    assert.equal(syncPetDecay(id)?.stage, 'dead');

    setClock.run(2, new Date(origin).toISOString(), id);
    assert.equal(syncPetDecay(id)?.stage, 'dead', 'late first read must not restart the grace period');
  } finally {
    Date.now = realNow;
  }

  console.log('test-arena: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}
