import golden from './fixtures/capacity-golden.json';
import { memberCapacity, teamCapacityTotal } from '../src/server/domain/rules.js';

describe('capacity golden numbers (shared with the Planning panel test)', () => {
  it.each(golden.cases)('$name matches the domain functions', (c) => {
    for (const m of c.members) {
      const got = memberCapacity(c.workingDays, { daysOff: m.daysOff, focusFactor: m.focusFactor });
      expect(got.availableDays).toBe(m.availableDays);
      expect(got.capacityDays).toBe(m.capacityDays);
    }
    expect(
      teamCapacityTotal(
        c.workingDays,
        c.members.map((m) => ({ daysOff: m.daysOff, focusFactor: m.focusFactor })),
      ),
    ).toEqual(c.team);
  });
});
