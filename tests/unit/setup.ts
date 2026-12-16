import 'fake-indexeddb/auto';
import { beforeEach } from 'vitest';
import { AutoPilotDB, setDb } from '@/core/db';
import { resetKvForTests } from '@/core/kv';
import { forgetKeyInMemory } from '@/core/vault';

let n = 0;
beforeEach(() => {
  setDb(new AutoPilotDB(`test-${Date.now()}-${n++}`));
  resetKvForTests();
  forgetKeyInMemory();
});
