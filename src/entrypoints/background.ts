import { defineBackground } from 'wxt/utils/define-background';
import { startWorker } from '@/agent/worker';

export default defineBackground({
  type: 'module',
  main() {
    startWorker();
  },
});
