import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import WeekRecap from '../components/WeekRecap.jsx';

afterEach(cleanup);

const pick = (over) => ({
  display_name: 'ann', result: 'win', picked_team: 'home',
  home_team: 'Ohio State', away_team: 'Michigan', margin: 3, ...over,
});

// The MVP is the biggest cover by the server's margin — an over/under pick
// that cleared its line by a lot used to be scored as 0 and never won it.
test('MVP goes to the largest cover margin, over/under included', () => {
  render(
    <WeekRecap
      picks={[
        pick({ display_name: 'ann', margin: 3 }),
        pick({ display_name: 'bob', picked_team: 'over', margin: 14 }),
      ]}
    />
  );
  const mvp = screen.getByText('MVP').parentElement;
  expect(mvp.textContent).toContain('bob');
  expect(mvp.textContent).toContain('covered by 14.0');
  expect(mvp.textContent).toContain('Over'); // not the away team
});
