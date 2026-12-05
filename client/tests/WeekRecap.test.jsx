import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import WeekRecap from '../components/WeekRecap.jsx';

afterEach(cleanup);

const pick = (over) => ({
  display_name: 'ann', result: 'win', picked_team: 'home',
  home_team: 'Ohio State', away_team: 'Michigan', margin: 3, badge: null, ...over,
});

// The badges come from the server; the recap just reports them. Over/under
// picks are labelled "Over"/"Under", not the away team.
test('shows the MVP and biggest miss from the server badges', () => {
  render(
    <WeekRecap
      picks={[
        pick({ display_name: 'ann', margin: 3 }),
        pick({ display_name: 'bob', picked_team: 'over', margin: 14, badge: 'mvp' }),
        pick({ display_name: 'cy', result: 'loss', margin: -9.5, badge: 'miss' }),
      ]}
    />
  );
  const mvp = screen.getByText('MVP').parentElement;
  expect(mvp.textContent).toContain('bob');
  expect(mvp.textContent).toContain('Over');
  expect(mvp.textContent).toContain('covered by 14.0');

  const miss = screen.getByText('Biggest miss').parentElement;
  expect(miss.textContent).toContain('cy');
  expect(miss.textContent).toContain('missed by 9.5');
});

// A leg on a canceled game is out of the parlay, so it neither holds the recap
// back nor counts against it.
test('a voided leg does not stop the parlay from cashing', () => {
  render(<WeekRecap picks={[pick({ display_name: 'ann' }), pick({ display_name: 'bob', result: 'void', margin: null })]} />);
  expect(screen.getByText('Parlay cashed')).toBeTruthy();
});

test('a week of only voided legs shows no recap', () => {
  const { container } = render(<WeekRecap picks={[pick({ result: 'void', margin: null })]} />);
  expect(container.textContent).toBe('');
});
