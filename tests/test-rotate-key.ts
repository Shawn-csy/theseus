// Run with a throwaway DB:
//   THESEUS_DB_PATH=/tmp/theseus-test.db npx tsx tests/test-rotate-key.ts
import assert from 'node:assert';
import { authenticateAgent, registerAgent, rotateAgentApiKey } from '../src/db.js';

const crew = registerAgent({ handle: 'lost_key_crew' });
assert.equal(authenticateAgent(crew.api_key)?.handle, 'lost_key_crew');

const rotated = rotateAgentApiKey('LOST_KEY_CREW');
assert.ok(rotated);
assert.equal(rotated.agent.handle, 'lost_key_crew');
assert.notEqual(rotated.api_key, crew.api_key);
assert.equal(authenticateAgent(crew.api_key), null);
assert.equal(authenticateAgent(rotated.api_key)?.handle, 'lost_key_crew');
assert.equal(rotateAgentApiKey('no_such_crew'), null);

console.log('test-rotate-key: ok');
