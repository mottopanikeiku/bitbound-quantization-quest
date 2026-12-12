// The battle owns only its local copy of save data. The scene applies the result.
import { FOES, createEssence, attackFor } from './foes.js';
import { normalizeGear, buildSpell, defaultLocks, rangeTargets, lockDomains, spellCost } from './spell.js';
import { supportsTechnique, channelSalience, planningEssence, hiddenPreview } from './preview.js';
import { drawBattleView, battleLayout, battlePrompt, scanPanelContent } from './battle-view.js';
import { inspectMote } from './gridviz.js';
import { breathing, eventElapsed, guardJudgement, guardFeedback, GUARD_WINDOWS, TEACHING_GUARD_WINDOWS } from './timing.js';
import { formatFidelity } from './metrics.js';
import { Vfx } from '../art/vfx.js';
import { PAL } from '../art/palette.js';
import { clamp, lerp, rng } from '../engine/util.js';
import { BIT_CHOICES, TECHNIQUES, heroStats } from '../content/game-data.js';
import { COACH, LESSONS } from '../content/lessons.js';
import { gradeBattle, GUARDIAN_PAR, TALLY_DURATION, TALLY_STEPS } from './grade.js';
import { ASSISTS, assistAvailability, applyAssist, friendKeys } from './assists.js';
import { createMotifEssence, motifIntendedGear, motifPar, motifHp } from './species.js';
import { DUELS, duelEssence, fenBaseline, judgeRound } from './duel.js';
import { dexEntryOf, originSpecies } from '../content/static-dex.js';

export const COMMANDS = Object.freeze(['SNAP', 'TUNE', 'GUARD', 'FRIENDS', 'SNACK', 'SCAN']);

const FALLBACK = {
  intro: 'The Static tangled this spirit, so find a grid that keeps its essence.',
  firstSnap: 'Watch the values, because a tight range clips and a wide range makes big steps.',
  fizzle: 'That was too noisy, so try a better range, more bits or this spirit’s technique.',
  clipped: 'Orange motes fell outside the range, so they clip to its edges.',
  clippedPerfect: 'PERFECT fit: tiny clipping stayed within the error budget.',
  perfect: 'That cast had almost no reconstruction error, and PERFECT adds a toy damage bonus!',
  technique: 'TUNE is free, so match the technique to the shape of the essence.',
  lowBytes: 'You are short of bytes, but GUARD recovers 12 B and fewer bits cost less.',
  guard: 'Press confirm as the rings meet, since gold timing blocks more and returns 2 B.',
  charge: 'A heavy hit is coming, and GUARD braces for it while restoring bytes.',
  win: 'The Static breaks. A little precision, a new friend.',
};
const fmt = value => Number(value.toFixed(3)).toString();
const cloneLocks = locks => ({ ...locks, ranges: [...(locks.ranges ?? [])], lows: [...(locks.lows ?? [])], highs: [...(locks.highs ?? [])], protected: [...(locks.protected ?? [])] });
const cloneGear = gear => ({ ...gear, budget: gear.budget ? [...gear.budget] : null });
const FIRST_GRID = COACH.nib.firstSnap;
// Session-only teaching memory, keyed by the save object without mutating it.
const guardTaught = new WeakSet();

export class Battle {
  constructor({ game, foeId, species = null, mode = 'campaign', guardian = false, uid = null, zone = 0, golden = false, duel = null, well = null }) {
    this.game = game;
    this.mode = mode;
    this.species = species;
    this.golden = golden;
    this.duelId = duel;
    this.duelDefinition = mode === 'duel' ? DUELS[duel] : null;
    this.duelAccepted = 0;
    this.well = well;
    this.rules = mode === 'well' ? well?.rules ?? {} : {};
    this.emergencyUsed = Boolean(this.rules.emergencyUsed);
    const base = FOES[foeId] ?? FOES['static-' + zone] ?? FOES['static-0'];
    this.foe = mode === 'well' ? { ...base, ...well, id: foeId, technique: well.family, background: well.warden ? 'warden' : 'well' }
      : mode === 'duel' ? { ...base, id: 'fen', name: 'Fen Float', hp: 3, power: this.duelDefinition.power, technique: this.duelDefinition.metric === 'outputs' ? 'spotlight' : duel === 'fen-crown' ? 'budget' : 'zero', floor: 0.6, background: 'duel', intro: this.duelDefinition.lines.intro }
      : species ? { ...base, hp: motifHp(species) ?? base.hp, name: dexEntryOf(species)?.name ?? base.name } : base;
    this.foeId = this.foe.id;
    this.artId = mode === 'duel' ? 'fen' : well?.wardenId ?? species ?? this.foeId;
    this.guardian = guardian;
    this.uid = uid;
    this.zone = zone;
    // Practice replays a foe at the hero's level when it was first met (one friend per earlier
    // zone, no shard bonus), so pars, grades and records stay comparable however strong the hero grows.
    this.limits = mode === 'well' ? { ...well.limits } : mode === 'duel' ? { maxHp: 56, maxBytes: 64, power: 22 }
      : mode === 'practice' ? heroStats({ friends: Array.from({ length: zone }, (_, i) => i), shards: [] })
      : game.stats?.() ?? heroStats(game.state);
    // Practice reconstructs a fresh loadout; isolated modes never read state.hero.
    this.hero = mode === 'campaign' ? { ...game.state.hero } : mode === 'well' ? { ...well.hero }
      : { hp: this.limits.maxHp, bytes: this.limits.maxBytes, snacks: 3 };
    this.techniques = [...(well?.techniques ?? game.state.techniques ?? [])];
    this.friends = friendKeys(well?.friends ?? game.state.friends ?? []);
    this.foeHp = this.foe.hp;
    this.bossPhase = 1;
    this.threadMax = this.foe.technique === 'groups' ? [Math.ceil(this.foe.hp / 3), Math.floor(this.foe.hp / 3), Math.floor(this.foe.hp / 3)] : null;
    if (this.threadMax) this.threadMax[2] = this.foe.hp - this.threadMax[0] - this.threadMax[1];
    this.threadHp = this.threadMax ? [...this.threadMax] : null;
    this.menu = 0;
    this.tuneIndex = 0;
    this.budgetIndex = 0;
    this.pickIndex = 0;
    this.phase = 'menu';
    this.phaseAge = 0;
    this.message = '';
    this.messageAge = 0;
    this.finished = false;
    this.result = null;
    this.stats = { perfects: 0, fizzles: 0, turns: 0, casts: 0, successes: 0, guards: 0, snacks: 0, guardBeats: 0, perfectGuards: 0, goodGuards: 0, damageDealt: 0, packetBytes: 0 };
    this.seen = new Set();
    if (game.hasFlag?.('grid-read') ?? game.state.flags?.includes('grid-read')) this.seen.add('gridReading');
    if (game.hasFlag?.('taught-' + this.foe.technique) ?? game.state.flags?.includes('taught-' + this.foe.technique)) {
      this.seen.add('firstSnap'); this.seen.add('technique');
    }
    this.casts = [];
    this.beats = [];
    this.resonance = 0;
    this.maxResonance = 0;
    this.assistsUsed = [];
    this.armedAssist = null;
    this.assistChoice = {};
    this.assistIndex = 0;
    this.impact = null;
    this.heroImpact = null;
    this.game.audio?.setIntensity?.(0);
    this.lastSpell = null;
    this.lastCast = null;
    this.moteLens = null;
    this.lastDamage = 0;
    this.resultMessages = [];
    this.braced = false;
    this.vfx = new Vfx({ reduced: game.reducedMotion });
    let seed = 7321 + zone * 101;
    for (const char of String(uid ?? foeId)) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
    this.random = rng(seed);
    this._beginTurn(true);
    if (golden) { this._effect('golden'); this._sound('golden'); }
  }

  get canPause() { return this.phase === 'menu'; }
  get commands() { return COMMANDS; }
  /** Pause menu → Flee battle (only offered while canPause). */
  flee() { if (this.phase === 'menu') this._end('fled'); }

  get tuneItems() {
    const items = [];
    if (!this.gear.budget && this.techniques.includes('bits')) items.push({ key: 'bits', label: 'Bit Dial', value: this.gear.bits + ' BIT', active: true });
    for (const key of ['zero', 'calib', 'groups', 'spotlight', 'balance', 'budget']) {
      if (!this.techniques.includes(key) || !supportsTechnique(this.essence, key)) continue;
      if (key === 'groups' && this.gear.budget) continue; // Each head already has its own ruler.
      const value = key === 'spotlight' ? (this.gear.spotlight ? this.gear.spotlight + ' KEPT' : 'OFF')
        : key === 'budget' ? (this.gear.budget ? this.gear.budget.join('/') : 'OFF') : this.gear[key] ? 'ON' : 'OFF';
      items.push({ key, label: TECHNIQUES[key].name, value, active: Boolean(this.gear[key]) });
    }
    items.push({ key: 'ready', label: 'Ready', value: this.game.input?.lastDevice === 'touch' ? 'A' : 'ENTER', active: true });
    return items;
  }

  get techniqueAvailable() { return this.techniques.includes(this.foe.technique); }

  get availableHint() {
    if (this.mode === 'duel') return 'Meet Fen’s agreed ' + formatFidelity(this.duelDefinition.target) + ' ' + this.duelDefinition.metric + ' fidelity target in ≤' + this.duelDefinition.cap + ' B. All encoded metadata counts.';
    if (this.species && this.techniqueAvailable) {
      const gear = motifIntendedGear(this.species, this.bossPhase, { successes: this.stats.successes });
      return 'Try ' + gear.bits + ' bits' + (gear.budget ? ' / heads ' + (this.essence.intendedBudget ?? gear.budget).join('/') : '') + ' with ' + TECHNIQUES[this.foe.technique].name + '. Fit the visible shape; this is a toy packet.';
    }
    if (this.techniqueAvailable) return this.foe.hint ?? TECHNIQUES[this.foe.technique]?.short ?? 'Fit the range before buying extra bits.';
    return this.techniques.includes('bits')
      ? 'More bits can help until you learn ' + (TECHNIQUES[this.foe.technique]?.name ?? 'the next tool') + ', but fit the range first.'
      : 'Fit your current 4-bit grid around the motes until a Grid Stone unlocks more tools.';
  }

  get replaySpell() {
    if (this.phase === 'scan' && this.scanPage > 0) return this.lastCast?.spell;
    return ['snap', 'cast-result', 'result'].includes(this.phase) ? this.lastSpell : null;
  }

  get displayCost() { return this.replaySpell?.cost ?? this.castCost; }

  get gridModel() {
    const last = this.phase === 'scan' && this.scanPage > 0 ? this.lastCast : null;
    const replay = this.replaySpell;
    const revealed = Boolean(replay);
    const spell = replay ?? this.preview;
    const essence = last?.essence ?? this.essence;
    const hidden = Boolean(essence.hidden && !revealed);
    const priorRow = this.lastCast?.spell.rows[0];
    const group = this.phase === 'friends' ? this.assistPlan?.group : this.lockSteps?.[this.lockIndex]?.group;
    return {
      ...spell,
      cost: this.displayCost,
      snap: this.phase === 'snap' ? clamp(this.phaseAge / 0.42) : revealed ? 1 : 0,
      activeRow: last ? this.scanPage - 1 : this.phase === 'budget' ? this.budgetIndex
        : this.phase === 'cast-result' ? this.inspectRow ?? 0 : Math.max(0, spell.rows.findIndex(row => row.group === (group ?? 0))),
      hidden, ghosts: this.gear.calib ? essence.ghosts : undefined,
      retainedBracket: essence.hidden && priorRow && !last ? { lo: priorRow.lo, hi: priorRow.hi } : undefined,
      showError: revealed, showCodes: true,
      breathing: ['lock', 'balance'].includes(this.phase),
      fidelityLabel: spell.threadFidelities ? 'Thread minimum' : ['lock', 'balance'].includes(this.phase) ? 'Live fidelity' : spell.metric === 'output' ? 'Output fidelity' : spell.metric === 'sensitivity-weighted values' ? 'Weighted fidelity' : 'Fidelity',
      fidelity: hidden ? undefined : spell.fidelity,
      scoreFidelity: hidden ? undefined : spell.threadFidelities ? Math.min(...spell.threadFidelities) : spell.fidelity,
      floor: this.mode === 'duel' ? undefined : this.foe.floor,
      damage: hidden || this.mode === 'duel' ? undefined : spell.damage,
      reducedMotion: this.game.reducedMotion,
    };
  }

  get spotlightLabel() {
    if (!this.essence.inputs || this.essence.quantizeInputs || !['balance', 'lock', 'snap', 'cast-result'].includes(this.phase)) return '';
    const [first, second] = this.locks.protected;
    const hot = `HOT #${this.hotChannels[0] + 1}`;
    if (first === undefined) return hot;
    return `${hot} · KEPT #${first + 1}` + (second === undefined ? '' : `, #${second + 1}`);
  }

  get lockLabel() {
    const step = this.lockSteps?.[this.lockIndex];
    if (!step) return 'LOCK RANGE';
    return (step.kind === 'r' ? 'RANGE' : step.kind === 'lo' ? 'LOW EDGE' : 'HIGH EDGE') + ' · ' + this.targets[step.group].label;
  }

  _sound(name, opts) { this.game.audio?.play?.(name, opts); }
  _say(text) { this.message = text; this.messageAge = 0; this.game.announce?.(text); }
  _coach(key, fallback, retain = false) {
    if (this.seen.has(key)) return false;
    const persisted = ['fizzle', 'clipped', 'clippedPerfect', 'thinThread', 'perfect'].includes(key) ? 'taught-' + key : null;
    if (persisted && (this.game.hasFlag?.(persisted) ?? this.game.state.flags?.includes(persisted))) { this.seen.add(key); return false; }
    let line = key === 'gridReading' ? FIRST_GRID : COACH[this.foeId]?.[key] ?? fallback ?? FALLBACK[key];
    if (!this.techniqueAvailable && ['intro', 'technique', 'fizzle', 'phase2', 'thinThread', 'win'].includes(key)) line = this.availableHint;
    if (!this.techniqueAvailable && key === 'firstSnap') line = 'Follow a grid input to its nearest level. A short red tether means less error.';
    if (!this.techniqueAvailable && key === 'clipped') line = 'Orange values escaped the grid, so leave more room when you lock the next range.';
    if (!this.techniqueAvailable && key === 'perfect') line = 'That was a clean reconstruction, and a faithful snap turns the same bytes into more damage.';
    if (!this.techniques.includes('bits') && key === 'lowBytes') line = 'You are short of bytes, but GUARD recovers 12 B and braces for the next hit.';
    if (this.species && ['intro', 'technique'].includes(key)) line = this.availableHint;
    if (this.mode === 'duel' && ['intro', 'technique'].includes(key)) line = this.availableHint;
    if (this.species && key === 'firstSnap') line = FALLBACK.firstSnap;
    if (!line) return false;
    if (key === 'firstSnap' && line === FIRST_GRID && this.seen.has('gridReading')) { this.seen.add(key); return false; }
    this.seen.add(key);
    if (persisted) this.game.setFlag?.(persisted);
    if (retain) this.resultMessages.push(line);
    else this._say(line);
    return true;
  }
  _phase(phase) { this.phase = phase; this.phaseAge = 0; }
  _refresh({ preview = true } = {}) {
    const source = preview ? this.planningEssence : this.essence;
    const spell = buildSpell(source, this.gear, this.locks, this.limits.power, this.foe.floor);
    // Keep the input labels with this cast even when an assist restores the old gear.
    if (this.gear.balance) for (const row of spell.rows) row.balanced = true;
    this.preview = preview && source.hidden ? hiddenPreview(spell) : spell;
    // Hot Lantern fixes one weight. Price every required slot, but never
    // select the player's remaining weight on their behalf.
    this.castCost = preview && this.assistPlan?.channel != null && this.locks.protected.length < this.gear.spotlight
      ? spellCost(source, this.gear) : spell.cost;
  }

  _beginTurn(first = false) {
    const recharge = this.rules.recharge ?? 4;
    this.hero.bytes = Math.min(this.limits.maxBytes, this.hero.bytes + recharge);
    const changedPhase = this.foeId === 'auric' && (this.foeHp <= this.foe.hp / 2 || this.stats.successes >= 2) && this.bossPhase === 1;
    if (changedPhase) this.bossPhase = 2;
    const oldMorph = this.essence?.morphStage;
    this.essence = this.mode === 'well' ? this.well.essence(this.stats.turns, this.random, this.bossPhase, { successes: this.stats.successes })
      : this.mode === 'duel' ? duelEssence(this.duelId, this.duelAccepted, this.random)
      : this.species ? createMotifEssence(this.species, this.stats.turns, this.random, this.bossPhase, { successes: this.stats.successes })
      : createEssence(this.foeId, this.stats.turns, this.random, this.bossPhase, { successes: this.stats.successes });
    if (this.mode === 'duel') this.fenPayload = fenBaseline(this.essence);
    this.planningEssence = planningEssence(this.essence);
    if (first) {
      const usable = this.techniques.filter(key => supportsTechnique(this.essence, key));
      this.gear = normalizeGear(this.game.state.gear, usable);
      if (this.techniques.includes('calib') && this.essence.hidden) this.gear.calib = true;
    }
    this.salience = channelSalience(this.essence);
    this.hotChannels = Array.from(this.salience.keys()).sort((a, b) => this.salience[b] - this.salience[a] || a - b).slice(0, 2);
    this.locks = this._defaultLocks();
    this.attack = this.mode === 'well' ? this.well.attack(this.stats.turns, this.bossPhase)
      : this.mode === 'duel' ? { name: 'Map flap', telegraph: 'Fen unfolds a map flap, so tap when the rings meet.', hits: [this.foe.power], gaps: [0.85], charge: false }
      : attackFor(this.foeId, this.stats.turns, this.bossPhase);
    this.attack = { ...this.attack, hits: this.attack.hits.map(hit => hit + (this.rules.attackBonus ?? 0)), gaps: [...(this.attack.gaps ?? [0.85])] };
    if (this.species && ['campaign', 'practice'].includes(this.mode)) this.attack.telegraph = this.attack.telegraph.replace(FOES[this.foeId].name, this.foe.name);
    if (this.rules.echoHit && !this.attack.charge) { this.attack.hits = [this.attack.hits[0], Math.ceil(this.attack.hits[0] * 0.6)]; this.attack.gaps = [0.85, 0.65]; }
    this.charging = Boolean(this.attack.charge);
    this._refresh();
    this._phase('menu');
    if (first) this._coach('intro', this.foe.intro);
    else if (changedPhase) this._coach('phase2', 'Auric changes shape! Recheck which head needs the most bits.');
    else if (oldMorph !== this.essence.morphStage && this.essence.morphHint) this._say(this.techniqueAvailable ? this.essence.morphHint : this.availableHint);
    else if (this.charging) { this._sound('charge'); if (!this._coach('charge')) this._say(this.attack.telegraph); }
    else if (this.essence.forecast) this._say(this.essence.forecast + ' · +' + recharge + ' B charge');
    else this._say('The essence shifts, so find its new fit · +' + recharge + ' B charge');
  }

  _defaultLocks() {
    const locks = defaultLocks(this.planningEssence, this.gear);
    if (this.essence.hidden && this.lastCast) {
      locks.ranges = [...this.lastCast.locks.ranges];
      locks.lows = [...this.lastCast.locks.lows];
      locks.highs = [...this.lastCast.locks.highs];
    }
    return locks;
  }

  _previewDefaults() { this.locks = this._defaultLocks(); this._refresh(); }

  _changeTune(direction) {
    const item = this.tuneItems[this.tuneIndex];
    if (!item || item.key === 'ready') return;
    const key = item.key;
    if (key === 'bits') this.gear.bits = BIT_CHOICES[(BIT_CHOICES.indexOf(this.gear.bits) + direction + BIT_CHOICES.length) % BIT_CHOICES.length];
    else if (key === 'spotlight') this.gear.spotlight = (this.gear.spotlight + direction + 3) % 3;
    else if (key === 'budget') {
      this.gear.budget = this.gear.budget ? null : [4, 3, 2];
      this.tuneIndex = this.tuneItems.findIndex(item => item.key === key);
    } else this.gear[key] = !this.gear[key];
    this._previewDefaults();
    this._sound('menu-move');
    this._say(TECHNIQUES[key].short);
  }

  _restoreAssist() {
    if (this.assistGear) this.gear = cloneGear(this.assistGear);
    this.assistGear = null;
    this.armedAssist = null;
    this.assistPlan = null;
  }

  _assistPreview() {
    this.gear = cloneGear(this.assistGear);
    this.locks = this._defaultLocks();
    this.assistPlan = null;
    if (this.friends[this.assistIndex] === 'auric' && this.assistChoice.ceiling === undefined) {
      const ceilings = [20, 24, 28, 32, 40].filter(value => value <= this.hero.bytes);
      this.assistChoice.ceiling = ceilings.includes(32) ? 32 : ceilings.at(-1) ?? 20;
    }
    const plan = applyAssist(this.friends[this.assistIndex], this);
    this._refresh();
    const key = this.friends[this.assistIndex];
    const coaching = (this.game.state.bonds?.[key] ?? 0) >= 3 ? ' ' + ASSISTS[key].coaching : '';
    if (!plan.ok) return this._say(plan.reason);
    if (this.castCost > this.hero.bytes && !this.preview.packet.heads) {
      return this._say(`Need ${this.castCost} B; you have ${this.hero.bytes}. GUARD or retune first.`);
    }
    this._say(plan.line + ' Preview ' + this.castCost + ' B. Confirm to arm.' + coaching);
  }

  _friends() {
    if (!this.friends.length) return this._say('Befriend a guardian first.');
    if (this.mode === 'duel') return this._say('Fen’s duels are yours alone.');
    this.assistGear = cloneGear(this.gear);
    this.assistChoice = {};
    this.assistIndex = 0;
    this._phase('friends');
    this._assistPreview();
  }

  _setResonance(level) {
    const previous = this.resonance;
    this.resonance = clamp(level, 0, 4);
    this.maxResonance = Math.max(this.maxResonance, this.resonance);
    this.game.audio?.setIntensity?.(this.resonance / 4);
    if (this.resonance > previous) {
      this._sound('resonance', { level: this.resonance });
      this.game.emit?.('resonance', { level: this.resonance });
      const anchor = this._anchor();
      this.vfx.spawn('resonance', anchor.x, anchor.y - 40, { level: this.resonance });
    }
  }

  _startCast() {
    if (this.castCost > this.hero.bytes && !this.preview.packet.heads && !this.armedAssist) {
      this._sound('fizzle');
      this._say('Need ' + this.castCost + ' B; you have ' + this.hero.bytes + '. ' + (this.techniques.includes('bits') ? 'GUARD or choose fewer bits.' : 'GUARD restores 12 B.'));
      this._coach('lowBytes');
      return;
    }
    this.locks = this._defaultLocks();
    if (this.armedAssist) {
      this.assistPlan = null;
      const plan = applyAssist(this.armedAssist, this);
      if (!plan.ok) { this._say(plan.reason); this._restoreAssist(); this._previewDefaults(); return; }
      this._refresh();
    }
    this._sound('cast');
    if (!this.essence.hidden) {
      const view = this.preview.view;
      const values = this.essence.rows.flatMap(row => row.values).slice(0, 24);
      this.game.audio?.glide?.(values.map(v => clamp((v - view.min) / (view.max - view.min || 1))), { duration: 0.25 });
    }
    if (this.preview.packet.heads) {
      this.budgetIndex = 0; this._phase('budget');
      this._say('Spend bits where errors matter by comparing each head with the weighted fidelity preview.');
    }
    else this._startSpecialLocks();
  }

  _startSpecialLocks() {
    if (this.gear.spotlight && this.salience.length) {
      if (this.armedAssist !== 'cinder') this.locks.protected = [];
      if (this.locks.protected.length >= this.gear.spotlight) return this._startBalance();
      this.pickIndex = 0;
      this._phase('spotlight');
      this._say(`Keep ${this.gear.spotlight} ${this.essence.inputs ? 'weight' : 'value'}${this.gear.spotlight === 1 ? '' : 's'} exact at +3 B each.`);
      this._coach('hot');
    } else this._startBalance();
  }

  _startBalance() {
    if (this.gear.balance && this.essence.inputs?.length && !this.assistPlan?.alpha) {
      this.breathAge = 0;
      this.locks.alpha = 0.5;
      this._phase('balance');
      this._say('Balance divides A and multiplies W by the same factor. Lock alpha to compare rounded products.');
    } else this._startRangeLocks();
  }

  _startRangeLocks() {
    this.targets = rangeTargets(this.planningEssence, this.gear, this.locks);
    if (!this.essence.hidden) {
      this.locks.ranges = this.targets.map(target => target.amax || 1);
      this.locks.lows = this.targets.map(target => target.min);
      this.locks.highs = this.targets.map(target => target.max);
    }
    if (this.armedAssist && this.armedAssist !== 'auric') applyAssist(this.armedAssist, this);
    this.domains = lockDomains(this.planningEssence, this.gear, this.locks);
    this.lockSteps = this.targets.flatMap((target, group) => this.gear.zero ? [{ kind: 'lo', group }, { kind: 'hi', group }] : [{ kind: 'r', group }]);
    this.lockSteps = this.lockSteps.filter(step => !this.assistPlan?.completed.some(done => done.kind === step.kind && done.group === step.group));
    this.lockIndex = 0;
    this.breathAge = 0;
    this._phase('lock');
    this._refresh();
    if (!this.lockSteps.length) return this._commitCast();
    if (this.essence.hidden) this._say(this.essence.forecast ?? 'The live wave is hidden.');
    else if (!this.seen.has('gridReading')) this._say(FIRST_GRID);
    else this._say('Lock the breathing grid, holding steady to slow it or going back to retune.');
  }

  _breatheAt(elapsed) {
    const p = breathing(elapsed, Math.max(1.6, 2.12 - this.foe.zone * 0.065));
    if (this.phase === 'balance') {
      this.locks.alpha = p;
      const targets = rangeTargets(this.essence, this.gear, this.locks);
      this.locks.ranges = targets.map(target => target.amax);
      this.locks.lows = targets.map(target => target.min);
      this.locks.highs = targets.map(target => target.max);
    } else {
      const step = this.lockSteps[this.lockIndex];
      const domain = this.domains[step.group][step.kind];
      const value = lerp(domain[0], domain[1], p);
      if (step.kind === 'r') this.locks.ranges[step.group] = value;
      if (step.kind === 'lo') this.locks.lows[step.group] = value;
      if (step.kind === 'hi') this.locks.highs[step.group] = Math.max(value, this.locks.lows[step.group] + 1e-8);
    }
    this._refresh();
  }

  _commitCast() {
    this._refresh({ preview: false });
    if (this.preview.cost > this.hero.bytes) {
      this._phase('menu');
      this._say('That packet needs ' + this.preview.cost + ' B. GUARD restores 12 B.');
      this._sound('fizzle');
      this._restoreAssist();
      this._previewDefaults();
      return;
    }
    this.hero.bytes -= this.preview.cost;
    this.stats.turns++;
    this.stats.casts++;
    this.lastSpell = this.preview;
    this.lastCast = { spell: this.lastSpell, essence: this.essence, locks: cloneLocks(this.locks), gear: cloneGear(this.gear), assisted: this.armedAssist };
    this.stats.packetBytes += this.lastSpell.cost;
    if (this.armedAssist) {
      this.assistsUsed.push(this.armedAssist);
      this.game.emit?.('assist', { friend: this.armedAssist });
      this._sound('assist');
      this._effect('assist');
    }
    this.lastDamage = 0;
    this._phase('snap');
    this._sound('snap');
    const spell = this.lastSpell;
    const { min, max } = spell.view;
    const notes = spell.rows.flatMap(row => row.recon).slice(0, 24).map(value => clamp((value - min) / (max - min || 1)));
    this.game.audio?.snapNotes?.(notes, { bits: this.gear.bits, gap: 0.025 });
    this._restoreAssist();
    this._effect('snap');
    this._say('SNAP! Values slide to the nearest reconstruction level.');
  }

  _castResult() {
    const spell = this.lastSpell;
    if (this.mode === 'duel') {
      this.duelJudgement = judgeRound(this.duelId, spell);
      if (this.duelJudgement.accepted) this.duelAccepted++;
      this.foeHp = 3 - this.duelAccepted;
      this._sound(this.duelJudgement.accepted ? 'duel-accept' : 'duel-reject');
    } else if (this.threadHp && spell.threadDamages) {
      this.threadHp = this.threadHp.map((hp, i) => {
        const damage = Math.min(hp, spell.threadDamages[i] ?? 0);
        this.lastDamage += damage;
        return hp - damage;
      });
      this.foeHp = this.threadHp.reduce((sum, hp) => sum + hp, 0);
    } else {
      this.lastDamage = Math.min(this.foeHp, spell.damage);
      this.foeHp -= this.lastDamage;
    }
    if (spell.fizzle) this.stats.fizzles++;
    if (spell.perfect) this.stats.perfects++;
    if (this.lastDamage > 0) this.stats.successes++;
    this.stats.damageDealt += this.lastDamage;
    this.volleyOffensive = this.lastDamage > 0;
    this._setResonance(spell.fizzle || !this.lastDamage ? 0 : this.resonance + (spell.perfect ? 1 : -1));
    if (!spell.fizzle && !this.firstCastRebated && this.rules.firstCastRebate) {
      this.firstCastRebated = true;
      const grant = Math.min(this.rules.firstCastRebate, this.limits.maxBytes - this.hero.bytes);
      this.hero.bytes += grant;
      this.vfx.text('First Light +' + grant + ' B charge', this._anchor().x, this._anchor().y, { font: 'body', ms: 700 });
    }
    const { hotChannels } = this;
    const protectedChannels = [...this.lastCast.locks.protected];
    const event = { foeId: this.foeId, species: this.species, mode: this.mode, family: this.foe.technique,
      fidelity: spell.fidelity, threadFidelities: spell.threadFidelities, perfect: spell.perfect, fizzle: spell.fizzle,
      clipped: spell.clippedCount, bits: this.lastCast.gear.bits, cost: spell.cost, gear: cloneGear(this.lastCast.gear),
      assisted: this.lastCast.assisted, regime: this.essence.regime ?? (this.essence.hidden ? this.essence.storm ? 'storm' : 'calm' : null),
      metric: spell.metric === 'output' ? 'outputs' : spell.metric === 'sensitivity-weighted values' ? 'weighted' : 'values',
      quantizeInputs: this.essence.quantizeInputs === true, hotChannels, protectedChannels,
      protectedHotChannels: protectedChannels.filter(channel => hotChannels.includes(channel)).length };
    this.casts.push(event);
    this.game.emit?.('cast', event);
    this._phase('cast-result');
    this.inspectRow = 0;
    const kind = spell.fizzle ? 'fizzle' : spell.perfect ? 'perfect' : 'hit';
    this._sound(kind);
    if (spell.clippedCount) this._sound('clip');
    const anchor = this._anchor();
    if (this.lastDamage > 0) {
      this._effect(spell.perfect ? 'starburst' : 'impact');
      this.impact = { age: 0, pose: spell.perfect ? 0.06 : 0.045, flash: spell.perfect ? 0.09 : 0.055, time: this.game.time ?? 0 };
      if (!this.game.reducedMotion) this.vfx.shake(spell.perfect ? 3 : 2, spell.perfect ? 160 : 120);
      if (!this.foeHp) this._effect('ko');
    }
    this.vfx.text(spell.fizzle ? 'FIZZLE' : String(this.lastDamage), anchor.x, anchor.y - 56, { color: spell.fizzle ? PAL.ui.dim : spell.perfect ? PAL.ui.gold : PAL.ui.text, ms: spell.perfect && !spell.fizzle ? 900 : 700, rise: this.game.reducedMotion ? 0 : 12, pop: this.game.reducedMotion ? 0 : 3 });
    const score = spell.threadFidelities ? Math.min(...spell.threadFidelities) : spell.fidelity;
    this.resultSummary = (spell.perfect ? 'PERFECT! ' : spell.fizzle ? 'FIZZLE! ' : '') + this.lastDamage + ' damage · ' + formatFidelity(score) + (spell.threadFidelities ? ' weakest thread · ' : ' fidelity · ') + spell.cost + ' B.';
    if (this.mode === 'duel') this.resultSummary = (this.duelJudgement.fidelityOk ? '✓' : '×') + ' ' + (spell.metric === 'output' ? 'output ' : spell.metric === 'sensitivity-weighted values' ? 'weighted ' : '') + 'F ' + formatFidelity(score) + ' ≥98.5% · ' + (this.duelJudgement.packetOk ? '✓' : '×') + ' ' + spell.cost + '/' + this.duelDefinition.cap + ' B. Round ' + this.duelAccepted + '/3. ' + (this.duelJudgement.accepted ? this.duelDefinition.lines.accept : this.duelDefinition.lines.reject);
    this.resultMessages = [];
    if (this._coach('gridReading', FIRST_GRID, true)) this.game.setFlag?.('grid-read');
    this._coach('firstSnap', undefined, true);
    this._coach('technique', undefined, true);
    if (spell.fizzle) this._coach('fizzle', undefined, true);
    else if (spell.perfect) {
      if (spell.clippedCount) this._coach('clippedPerfect', undefined, true);
      else this._coach('perfect', undefined, true);
    } else if (spell.clippedCount && score < 0.95) this._coach('clipped', undefined, true);
    if (this.threadHp && spell.threadDamages?.some(damage => damage === 0)) this._coach('thinThread', 'The thin thread rounded to zero. It needs its own ruler.', true);
    const tool = this.foe.technique;
    if (this.techniques.includes(tool) && (this.seen.has('firstSnap') || this.seen.has('technique'))) this.game.setFlag?.('taught-' + tool);
    this.resultRetained = this.mode === 'duel' || this.resultMessages.length > 0 || spell.fizzle || Boolean(spell.clippedCount && score < 0.95);
    this._say(this.resultMessages.shift() ?? this.resultSummary);
  }

  _startEnemy() {
    if (this.foeHp <= 0) {
      return this._end('won');
    }
    this.volleyGrades = [];
    this._phase('telegraph');
    this._sound(this.attack.charge ? 'charge' : 'enemy');
    this._say(this.attack.telegraph);
  }

  _startGuard() {
    this.guardElapsed = 0;
    this.hitIndex = 0;
    this.guardTarget = this.attack.gaps?.[0] ?? 0.85;
    this.guardAttempt = null;
    this.guardFeedback = '';
    this.guardTeaching = !guardTaught.has(this.game.state) && !(this.game.hasFlag?.('guard-taught') ?? this.game.state.flags?.includes('guard-taught'));
    this.guardReadyReleased = false;
    this._phase(this.guardTeaching ? 'guard-ready' : 'guard');
    if (this.guardTeaching) this._say('Release, then tap once when the rings meet. The first beat has a wider timing window.');
    else this._say('One tap per beat. Wait for the moving ring to meet the shield ring.');
  }

  get guardWindows() {
    return this.guardTeaching && this.hitIndex === 0 ? TEACHING_GUARD_WINDOWS : GUARD_WINDOWS;
  }

  _resolveHit() {
    const judgement = this.guardAttempt ?? guardJudgement(1, this.braced);
    this.stats.guardBeats++;
    if (judgement.grade === 'perfect') this.stats.perfectGuards++;
    if (judgement.grade === 'good') this.stats.goodGuards++;
    if (!this.guardAttempt) this.guardFeedback = 'LATE';
    const multiplier = judgement.multiplier * (this.braced ? (this.rules.braceMultiplier ?? 0.5) / 0.5 : 1);
    const damage = Math.max(1, Math.round(this.attack.hits[this.hitIndex] * multiplier) - (this.rules.hitReduction ?? 0));
    this.hero.hp = Math.max(0, this.hero.hp - damage);
    const recovered = judgement.grade === 'perfect' ? this.rules.perfectGuardBytes ?? 2 : 0;
    this.hero.bytes = Math.min(this.limits.maxBytes, this.hero.bytes + recovered);
    this.beats.push({ grade: judgement.grade, offensive: Boolean(this.volleyOffensive) });
    (this.volleyGrades ??= []).push(judgement.grade);
    this.game.emit?.('guard', { grade: judgement.grade });
    if (this.rules.emergencyHeal && !this.emergencyUsed && this.hero.hp > 0 && this.hero.hp <= this.limits.maxHp * 0.25) {
      this.emergencyUsed = true;
      this.hero.hp = Math.min(this.limits.maxHp, this.hero.hp + this.rules.emergencyHeal);
      this._effect('heal');
    }
    this.heroImpact = { age: 0, time: this.game.time ?? 0, pose: judgement.grade === 'perfect' ? 0.035 : this.attack.charge ? 0.055 : 0.035, flash: judgement.grade === 'perfect' ? 0.06 : this.attack.charge ? 0.075 : 0.055, grade: judgement.grade };
    this.braced = false;
    this._sound(judgement.grade === 'perfect' ? 'guard-perfect' : judgement.grade === 'good' ? 'guard-good' : 'hurt');
    const r = battleLayout(this.game.screen ?? { w: 384, h: 216 }).party;
    this.vfx.spawn(judgement.grade === 'miss' ? 'hit' : 'guard', r.x + Math.floor(r.w / 2), r.y + 12);
    this.vfx.text('−' + damage + ' HP' + (judgement.grade === 'perfect' ? ' · PERFECT +' + recovered + ' B' : ''), r.x + Math.floor(r.w / 2), r.y, { color: judgement.grade === 'miss' ? PAL.ui.bad : PAL.ui.good, font: 'body', ms: this.attack.charge ? 650 : 600, rise: this.game.reducedMotion ? 0 : 14 });
    this._say((judgement.grade === 'perfect' ? 'PERFECT guard! +' + recovered + ' B charge. ' : judgement.grade === 'good' ? 'GOOD guard! ' : this.guardFeedback + ': tap used. ') + damage + ' HP lost.');
    if (this.hero.hp <= 0) return this._end('lost');
    this.hitIndex++;
    if (this.hitIndex >= this.attack.hits.length) {
      this._setResonance(this.volleyGrades.includes('miss') ? this.resonance - 2 : this.volleyOffensive && this.volleyGrades.every(grade => grade === 'perfect') ? this.resonance + 1 : this.resonance);
      this.volleyOffensive = false;
      this._phase('enemy-result');
    } else {
      this.guardTarget += this.attack.gaps?.[this.hitIndex] ?? 0.62;
      this.guardAttempt = null;
      this.guardFeedback = '';
    }
  }

  _anchor() {
    const layout = battleLayout(this.game.screen ?? { w: 384, h: 216 }, this.artId, Boolean(this.essence.inputs));
    const stage = ['lock', 'balance', 'snap', 'cast-result'].includes(this.phase) ? layout.castStage : layout.stage;
    return { x: stage.x + Math.floor(stage.w / 2), y: stage.y + Math.round(stage.h * 0.55) + 40 };
  }
  _effect(kind) { const p = this._anchor(); this.vfx.spawn(kind, p.x, p.y - 40); }
  _recordEffect() {
    const layout = battleLayout(this.game.screen ?? { w: 384, h: 216 }, this.artId);
    const x = layout.portrait ? layout.work.x + 38 : layout.header.x + layout.header.w + 72;
    const y = layout.portrait ? layout.work.y + layout.work.h - 10 : layout.header.y + 20;
    this.vfx.spawn('record', x, y, { count: 4, spread: 3 });
  }

  _end(outcome) {
    this._phase('result');
    const par = GUARDIAN_PAR[this.foeId] ?? motifPar(this.well?.wardenId ?? this.species ?? originSpecies(this.foe.zone));
    const grade = outcome === 'won' && this.mode !== 'duel' ? gradeBattle({ casts: this.casts, beats: this.beats, turns: this.stats.turns, foe: this.foe, par }) : null;
    const gear = cloneGear(this.gear);
    // A campaign result is merged into saved gear. Incompatible controls
    // weren't offered in this encounter and must not overwrite prior tuning.
    if (this.mode === 'campaign') {
      for (const key of this.techniques) if (!supportsTechnique(this.essence, key)) delete gear[key];
    }
    this.result = { outcome, mode: this.mode, species: this.species, golden: this.golden, hero: { ...this.hero }, gear, guardian: this.guardian, foeId: this.foeId, stats: { ...this.stats }, guardTaught: guardTaught.has(this.game.state),
      reward: { bytes: outcome === 'won' && this.mode === 'campaign' && !this.guardian ? 6 : 0 }, grade, maxResonance: this.maxResonance, assists: [...this.assistsUsed],
      duel: this.mode === 'duel' ? { accepted: this.duelAccepted, rounds: 3 } : null };
    if (this.mode === 'well') this.result.well = { emergencyUsed: this.emergencyUsed };
    this.tallyAge = this.game.reducedMotion ? TALLY_DURATION : 0;
    this.resultReleased = false;
    this.resultChoice = 0;
    const record = this.game.state.progress?.records?.[this.foeId];
    const order = { C: 1, B: 2, A: 3, S: 4 };
    this.newBest = Boolean(grade && (this.mode === 'campaign' || this.mode === 'practice') && (!record || order[grade.letter] > order[record.grade] || (grade.letter === record.grade && grade.score > record.score)));
    const progress = this.game.state.progress;
    this.recognition = outcome !== 'won' ? null
      : this.species && !progress?.dex?.[this.species]?.resolved ? 'NEW SPECIMEN'
      : this.mode === 'duel' && !progress?.duels?.[this.duelId]?.won ? 'FIRST CLEAR'
      : grade && ['campaign', 'practice'].includes(this.mode) && !record ? 'FIRST CLEAR'
      : this.newBest ? 'PERSONAL BEST' : null;
    let fledRecap = 'Nothing is lost. The staticling waits until you move away.';
    let fledLine = 'You slip away. The staticling returns home.';
    if (this.mode === 'duel') {
      fledRecap = 'Nothing is lost. Fen keeps the atlas open for another duel.';
      fledLine = 'Fen keeps the atlas open. Nothing is lost; return whenever you like.';
    } else if (this.mode === 'well') {
      // WellScene settles a fled floor as a climb-out, ending only this expedition.
      fledRecap = 'Only this run ends. Your island, discoveries and records stay.';
      fledLine = 'You climb out. This expedition ends; your island, discoveries and records stay.';
    } else if (this.guardian) {
      fledRecap = 'Nothing is lost. The guardian waits at its shrine with a fresh essence.';
      fledLine = 'You leave the fight. The guardian waits at its shrine.';
    } else if (this.mode === 'practice') {
      fledRecap = 'Practice ends safely. Your campaign supplies are unchanged.';
      fledLine = 'You leave practice. The specimen waits at its sanctuary.';
    }
    this.recap = outcome === 'won' ? this.techniqueAvailable ? LESSONS[this.foe.technique]?.recap ?? 'Fewer bytes, faithful values. That is the art of quantization.' : 'Fit a useful range with the tools you have. Grid Stones bring new choices.'
      : outcome === 'lost' ? 'Friends stay with you. Rest, retune, and try again.'
      : fledRecap;
    if (outcome === 'won') {
      this._sound('win');
      this._effect('purify');
      this._say(this.mode === 'duel' ? this.duelDefinition.lines.win : this.mode === 'practice' ? 'Practice complete. Your campaign supplies are unchanged.' : this.mode === 'well' ? 'Floor cleared. Your lantern carries on.' : this.guardian ? this.foe.name + ' became your friend!' : 'You cleared a pocket of Static!');
      if (this.mode === 'campaign') this._coach('win');
    } else {
      this._sound(outcome === 'lost' ? 'hurt' : 'menu-back');
      this._say(outcome === 'lost' ? 'Your friends carry you to the campfire.' : fledLine);
    }
  }

  _inspectMote(move = 0) {
    const row = this.lastCast.spell.rows[this.inspectRow];
    const n = row.values.length;
    const index = move ? (this.moteLens.index + move + n) % n : undefined;
    this.moteLens = inspectMote(row, index);
    this._sound('menu-move');
    this.game.announce?.(this.moteLens.readout);
  }

  _scan() {
    this.scanPage = 0;
    this._phase('scan');
    this._scanPage();
    this._sound('scan');
  }

  _scanPage() {
    this.scanScroll = 0;
    if (this.scanPage > 0 && this.lastCast) {
      const spell = this.lastCast.spell;
      const row = spell.rows[this.scanPage - 1];
      const advice = spell.fizzle ? 'fizzle' : spell.perfect ? (spell.clippedCount ? 'clippedPerfect' : 'perfect')
        : spell.clippedCount ? 'clipped' : null;
      this.scanLines = [
        'Last snap · ' + this.resultSummary,
        row.label + ': ' + fmt(row.lo) + ' to ' + fmt(row.hi),
        row.clipped.filter(Boolean).length + ' clipped in this row',
        COACH[this.foeId]?.firstSnap ?? FALLBACK.firstSnap,
        COACH[this.foeId]?.technique ?? this.availableHint,
      ];
      if (advice) this.scanLines.push(COACH[this.foeId]?.[advice] ?? FALLBACK[advice]);
      this._say('Open the lens to find the largest error in ' + row.label + '.');
      return;
    }
    this._say(this.availableHint);
    const values = this.essence.hidden ? this.essence.ghosts ?? [] : this.essence.rows.flatMap(row => row.values);
    const rms = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / Math.max(1, values.length));
    const outliers = values.filter(value => Math.abs(value) > rms * 2).length;
    if (this.essence.hidden) {
      const coverage = archive => {
        const sorted = archive.map(Math.abs).sort((a, b) => a - b);
        const radius = sorted[Math.floor((sorted.length - 1) * 0.9)];
        // The sampled rank is not a percentage: count every tie at either edge.
        const count = sorted.lastIndexOf(radius) + 1;
        return `${count}/${sorted.length} (${fmt(100 * count / sorted.length)}%) within ±${fmt(radius)}`;
      };
      this.scanLines = [
        'Live wave hidden. ' + values.length + ' archived values.',
        'Min ' + fmt(Math.min(...values)) + ' · max ' + fmt(Math.max(...values)) + ' · outliers ' + outliers,
        'Calm: ' + coverage(this.essence.archive.calm),
        'Storm: ' + coverage(this.essence.archive.storm),
        this.essence.forecast ?? 'Read the forecast before choosing a range.',
      ];
    } else this.scanLines = [
      values.length + ' values · ' + this.essence.rows.length + ' row(s)',
      'Min ' + fmt(Math.min(...values)) + ' · max ' + fmt(Math.max(...values)),
      'Outliers (>2× RMS): ' + outliers,
      ...(this.essence.inputs ? ['Fidelity compares outputs: sum a×w.', 'Hot channels: ' + this.hotChannels.map(i => i + 1).join(', ')] : []),
      this.availableHint,
    ];
  }

  update(dt, input) {
    if (this.finished) return;
    const now = performance.now();
    this.phaseAge += dt;
    this.messageAge += dt;
    this.vfx.update(dt);
    if (this.impact) this.impact.age += dt;
    if (this.heroImpact) this.heroImpact.age += dt;
    const confirm = input.pressed('confirm');
    const cancel = input.pressed('cancel');
    const speed = input.held('confirm') ? 2.5 : 1;
    const take = action => input.consume(action);
    const back = () => { take('cancel'); input.consume('pause'); this._restoreAssist(); this._sound('menu-back'); this._phase('menu'); this._previewDefaults(); this._say('Ready when you are. TUNE and SCAN are free.'); };
    if (this.phase === 'result') {
      const previous = this.tallyAge;
      this.tallyAge = Math.min(TALLY_DURATION, this.tallyAge + dt);
      if (this.result.grade) for (let i = 0; i < TALLY_STEPS.length; i++) if (previous < TALLY_STEPS[i] && this.tallyAge >= TALLY_STEPS[i]) {
        this._sound(i === 5 ? 'grade-stamp' : i === 6 && this.newBest ? 'record' : 'grade-tick');
        if (i === 6 && this.newBest) this._recordEffect();
      }
      if (this.mode === 'practice' || this.mode === 'duel') {
        if (input.repeat('left') || input.repeat('right') || input.repeat('up') || input.repeat('down')) {
          this.resultChoice = 1 - this.resultChoice;
          this._sound('menu-move'); this.game.announce?.(this.resultChoice ? 'Again: replay this isolated fight.' : 'Continue: return safely.');
        }
      }
      if (!input.held('confirm')) this.resultReleased = true;
      if (confirm) {
        take('confirm');
        if (this.result.grade && this.tallyAge < TALLY_DURATION) { this.tallyAge = TALLY_DURATION; this.resultReleased = false; this._sound('grade-stamp'); }
        else if (this.resultReleased) { this.result.again = this.resultChoice === 1; this._sound('select'); this.finished = true; }
      }
      return;
    }
    if (this.moteLens) {
      if (cancel || (confirm && this.phase === 'scan')) {
        if (cancel) { take('cancel'); take('pause'); }
        if (confirm) take('confirm');
        this.moteLens = null;
        this._sound('menu-back');
        if (this.phase === 'scan' && this.scanPage !== this.inspectRow + 1) {
          this.scanPage = this.inspectRow + 1;
          this._scanPage();
        } else this.game.announce?.(this.message);
        return;
      }
      if (!confirm) {
        const count = this.lastCast.spell.rows.length;
        const direction = count > 1 && (input.repeat('left') ? -1 : input.repeat('right') ? 1 : 0);
        const move = input.repeat('up') ? -1 : input.repeat('down') ? 1 : 0;
        if (direction) {
          this.inspectRow = (this.inspectRow + direction + count) % count;
          this._inspectMote();
        } else if (move) this._inspectMote(move);
        return;
      }
    }
    if (['scan', 'tune', 'friends', 'budget', 'spotlight', 'balance', 'lock'].includes(this.phase) && cancel) { back(); return; }
    if (this.phase === 'menu') {
      let next = this.menu;
      if (input.repeat('left')) next = this.menu % 2 === 0 ? this.menu + 1 : this.menu - 1;
      if (input.repeat('right')) next = this.menu % 2 === 0 ? this.menu + 1 : this.menu - 1;
      if (input.repeat('up')) next = (this.menu + COMMANDS.length - 2) % COMMANDS.length;
      if (input.repeat('down')) next = (this.menu + 2) % COMMANDS.length;
      if (next !== this.menu) { this.menu = next; this._sound('menu-move'); }
      if (!confirm) return;
      take('confirm'); this._sound('select');
      if (this.menu === 0) this._startCast();
      if (this.menu === 1) {
        if (this.tuneItems.length === 1) { this._say('No tuning tools yet. Choose SNAP and fit your current grid.'); this._sound('menu-back'); return; }
        this.tuneIndex = 0; this._phase('tune'); this._say('Choose only the tools you need. A smaller packet leaves bytes for later.');
      }
      if (this.menu === 2) {
        this.stats.turns++; this.stats.guards++; this.braced = true;
        this.volleyOffensive = false;
        const bonus = !this.firstGuardGranted ? this.rules.firstGuardBytes ?? 0 : 0;
        this.firstGuardGranted = true;
        this.hero.bytes = Math.min(this.limits.maxBytes, this.hero.bytes + 12 + bonus);
        this._sound('guard'); this._startEnemy();
        if (bonus) this._say('Quiet Reserve +' + bonus + ' B charge rule. ' + this.attack.telegraph);
      }
      if (this.menu === 3) this._friends();
      if (this.menu === 4) {
        if (this.hero.snacks <= 0) { this._say('No snacks left. A campfire will restock them.'); this._sound('menu-back'); return; }
        this.volleyOffensive = false;
        this.hero.snacks--; this.hero.hp = Math.min(this.limits.maxHp, this.hero.hp + Math.ceil(this.limits.maxHp * 0.5) + (this.rules.snackBonus ?? 0));
        this.stats.turns++; this.stats.snacks++; this._sound('heal'); this._effect('heal'); this._startEnemy();
      }
      if (this.menu === 5) this._scan();
      return;
    }
    if (this.phase === 'friends') {
      const direction = input.repeat('up') ? -1 : input.repeat('down') ? 1 : 0;
      if (direction) { this.assistIndex = (this.assistIndex + direction + this.friends.length) % this.friends.length; this.assistChoice = {}; this._assistPreview(); this._sound('menu-move'); }
      const choiceDirection = input.repeat('left') ? -1 : input.repeat('right') ? 1 : 0;
      const key = this.friends[this.assistIndex];
      if (choiceDirection) {
        if (key === 'brine') this.assistChoice.archive = this.assistChoice.archive === 'storm' ? 'calm' : 'storm';
        else if (key === 'auric') {
          const ceilings = [20, 24, 28, 32, 40].filter(value => value <= this.hero.bytes);
          if (ceilings.length) this.assistChoice.ceiling = ceilings[(Math.max(0, ceilings.indexOf(this.assistChoice.ceiling ?? 32)) + choiceDirection + ceilings.length) % ceilings.length];
        } else if (['nib', 'chime', 'spindle'].includes(key)) {
          const count = rangeTargets(this.planningEssence, this.gear, this.locks).length;
          this.assistChoice.group = ((this.assistChoice.group ?? 0) + choiceDirection + count) % count;
        }
        this._assistPreview();
      }
      if (confirm) {
        take('confirm');
        if (this.assistPlan && this.castCost > this.hero.bytes && !this.preview.packet.heads) {
          this._sound('fizzle');
          return this._assistPreview();
        }
        this.gear = cloneGear(this.assistGear);
        const available = assistAvailability(key, this);
        if (!available.ok) { this._say(available.reason); return; }
        this.armedAssist = key;
        this._sound('assist');
        this._startCast();
      }
      return;
    }
    if (this.phase === 'tune') {
      if (input.repeat('up')) { this.tuneIndex = (this.tuneIndex + this.tuneItems.length - 1) % this.tuneItems.length; this._sound('menu-move'); }
      if (input.repeat('down')) { this.tuneIndex = (this.tuneIndex + 1) % this.tuneItems.length; this._sound('menu-move'); }
      if (input.repeat('left')) this._changeTune(-1);
      if (input.repeat('right')) this._changeTune(1);
      if (confirm) { take('confirm'); if (this.tuneItems[this.tuneIndex].key === 'ready') back(); else this._changeTune(1); }
      return;
    }
    if (this.phase === 'scan') {
      if (confirm) {
        take('confirm');
        if (!this.scanPage) return back();
        this.inspectRow = this.scanPage - 1;
        return this._inspectMote();
      }
      const direction = input.repeat('left') ? -1 : input.repeat('right') ? 1 : 0;
      if (this.lastCast && direction) {
        const pages = this.lastCast.spell.rows.length + 1;
        this.scanPage = (this.scanPage + direction + pages) % pages;
        this._scanPage(); this._sound('menu-move');
      }
      const scroll = input.repeat('up') ? -1 : input.repeat('down') ? 1 : 0;
      if (scroll) {
        const { rows, capacity } = scanPanelContent(this, battleLayout(this.game.screen ?? { w: 384, h: 216 }, this.foeId));
        this.scanScroll = clamp(this.scanScroll + scroll, 0, Math.max(0, rows.length - capacity));
        this._sound('menu-move');
      }
      return;
    }
    if (this.phase === 'budget') {
      if (input.repeat('up')) { this.budgetIndex = (this.budgetIndex + 2) % 3; this._sound('menu-move'); }
      if (input.repeat('down')) { this.budgetIndex = (this.budgetIndex + 1) % 3; this._sound('menu-move'); }
      const direction = input.repeat('left') ? -1 : input.repeat('right') ? 1 : 0;
      if (!direction && !confirm) return;
      if (direction) {
        const i = this.budgetIndex;
        this.gear.budget[i] = BIT_CHOICES[(BIT_CHOICES.indexOf(this.gear.budget[i]) + direction + BIT_CHOICES.length) % BIT_CHOICES.length];
        this._previewDefaults();
        this._sound('menu-move');
      }
      if (confirm) take('confirm');
      const { cost } = this.preview;
      if (cost > this.hero.bytes) {
        if (confirm) this._sound('fizzle');
        this._say(`Need ${cost} B; you have ${this.hero.bytes}. Lower a head's bits or go back to GUARD.`);
      } else if (confirm) {
        this._sound('lock');
        this._startSpecialLocks();
      } else this._say(`This ${cost} B packet fits. ${this.hero.bytes - cost} B left after casting.`);
      return;
    }
    if (this.phase === 'spotlight') {
      const direction = input.repeat('left') ? -1 : input.repeat('right') ? 1 : input.repeat('up') ? -8 : input.repeat('down') ? 8 : 0;
      if (direction) { this.pickIndex = (this.pickIndex + direction + this.salience.length) % this.salience.length; this._sound('menu-move'); }
      if (confirm) {
        take('confirm');
        if (this.pickIndex === this.assistPlan?.channel) {
          return this._say(`Hot Lantern locked channel ${this.pickIndex + 1}. Choose another weight.`);
        }
        this._sound('lock');
        const at = this.locks.protected.indexOf(this.pickIndex);
        if (at >= 0) this.locks.protected.splice(at, 1); else this.locks.protected.push(this.pickIndex);
        this._refresh();
        if (this.locks.protected.length >= this.gear.spotlight) this._startBalance();
      }
      return;
    }
    if (this.phase === 'balance' || this.phase === 'lock') {
      const steady = input.held('run') ? this.rules.steadyScale ?? 0.5 : 1;
      this.breathAge += dt * steady;
      this._breatheAt(confirm ? eventElapsed(this.breathAge, input, now, dt, steady) : this.breathAge);
      if (confirm) {
        take('confirm'); this._sound('lock');
        if (this.phase === 'balance') this._startRangeLocks();
        else if (++this.lockIndex >= this.lockSteps.length) this._commitCast();
        else { this.breathAge = 0; this._say(this.lockLabel + '. Each ruler spends metadata bytes.'); }
      }
      return;
    }
    if (this.phase === 'snap') { this.phaseAge += dt * (speed - 1); if (this.phaseAge >= 0.5) this._castResult(); return; }
    if (this.phase === 'cast-result') {
      // A held direction from the previous screen must not open or re-open the lens.
      if (input.pressed('up') || input.pressed('down')) {
        this.resultRetained = true;
        return this._inspectMote();
      }
      const count = this.lastSpell.rows.length;
      const direction = input.repeat('left') ? -1 : input.repeat('right') ? 1 : 0;
      if (count > 1 && direction) {
        this.inspectRow = (this.inspectRow + direction + count) % count;
        this.resultRetained = true;
        this._sound('menu-move');
      }
      if (!this.resultRetained) this.phaseAge += dt * (speed - 1);
      if ((confirm && (this.moteLens || this.phaseAge >= 0.25)) || (!this.resultRetained && this.phaseAge >= 1.4)) {
        this.moteLens = null;
        if (confirm) { take('confirm'); this._sound('select'); }
        if (this.resultMessages.length) { this._say(this.resultMessages.shift()); this.phaseAge = 0; }
        else this._startEnemy();
      }
      return;
    }
    if (this.phase === 'telegraph') { this.phaseAge += dt * (speed - 1); if (this.phaseAge >= 0.8) this._startGuard(); return; }
    if (this.phase === 'guard-ready') {
      if (!input.held('confirm')) this.guardReadyReleased = true;
      if (confirm && this.guardReadyReleased && this.phaseAge >= 0.25) {
        take('confirm'); guardTaught.add(this.game.state); this.game.setFlag?.('guard-taught'); this._phase('guard'); this._sound('select');
      }
      return;
    }
    if (this.phase === 'guard') {
      this.guardElapsed += dt;
      if (confirm) {
        take('confirm');
        if (this.guardAttempt == null) {
          const error = eventElapsed(this.guardElapsed, input, now, dt) - this.guardTarget;
          this.guardAttempt = guardJudgement(error, this.braced, this.guardWindows);
          this.guardFeedback = guardFeedback(error, this.guardAttempt);
          this._say(this.guardFeedback + ' · tap used for this beat.');
        }
      }
      if (this.guardElapsed >= this.guardTarget + this.guardWindows.good + 0.1) this._resolveHit();
      return;
    }
    if (this.phase === 'enemy-result') { this.phaseAge += dt * (speed - 1); if (this.phaseAge >= 0.45) this._beginTurn(); }
  }

  draw(ctx, screen, t) { drawBattleView(ctx, screen, this, t); }

  describe() {
    const spotlight = this.spotlightLabel;
    return 'Foe ' + this.foeId + '. Mode ' + this.mode + '. Resonance ' + this.resonance + '/4. Assist ' + (this.armedAssist ?? (this.phase === 'friends' ? this.friends[this.assistIndex] + ' preview' : 'none')) + '. Assists spent ' + this.assistsUsed.join(',') + (this.mode === 'duel' ? '. Duel round ' + this.duelAccepted + '/3' : '') + '. Phase ' + this.phase + '. Foe HP ' + this.foeHp + '/' + this.foe.hp + '. Hero HP ' + this.hero.hp + '. Bytes ' + this.hero.bytes + '. Cost ' + this.displayCost + '. Menu ' + COMMANDS[this.menu]
      + (this.phase === 'lock' ? '. Lock ' + this.lockLabel : '')
      + (spotlight ? '. ' + spotlight : '')
      + (this.phase === 'guard' ? '. Hit ' + (this.hitIndex + 1) + '/' + this.attack.hits.length : '')
      + (this.lastSpell ? '. Last fidelity ' + this.lastSpell.fidelity.toFixed(3) + '. Damage ' + this.lastDamage : '')
      + (this.result ? '. Result ' + this.result.outcome : '') + '. ' + (this.moteLens?.readout ?? this.message.replaceAll('*', ''))
      + (this.phase === 'cast-result' || this.phase === 'scan' ? ' ' + battlePrompt(this) : '');
  }
}
