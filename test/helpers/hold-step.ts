import { deferred } from './deferred.js';

/** wait 通知已进入这一步，等到 release 放行。 */
export function holdStep() {
  const entered = deferred();
  const gate = deferred();
  return {
    entered: entered.promise,
    wait() {
      entered.resolve();
      return gate.promise;
    },
    release: gate.resolve,
  };
}
