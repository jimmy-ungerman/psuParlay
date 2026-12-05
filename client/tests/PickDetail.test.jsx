import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import PickDetail from '../components/PickDetail.jsx';

afterEach(cleanup);

const live = (over) => ({
  display_name: 'ann', result: 'loss', picked_team: 'home', current_line: -3.5,
  home_team: 'Penn State', away_team: 'Ohio State', home_score: 24, away_score: 21,
  game_status: 'complete', margin: -0.5, badge: null, ...over,
});

test('shows how much a pick missed by', () => {
  render(<PickDetail pick={live()} isHistorical={false} />);
  expect(screen.getByText('missed by 0.5')).toBeTruthy();
});

test('shows covered-by and the weekly badge', () => {
  render(<PickDetail pick={live({ result: 'win', margin: 7, badge: 'mvp' })} isHistorical={false} />);
  expect(screen.getByText('covered by 7')).toBeTruthy();
  expect(screen.getByText('MVP')).toBeTruthy();
});

test('pushes say push; pending picks show no margin', () => {
  const { rerender } = render(<PickDetail pick={live({ result: 'push', margin: 0 })} isHistorical={false} />);
  expect(screen.getByText('push')).toBeTruthy();
  rerender(<PickDetail pick={live({ result: 'pending', margin: 2 })} isHistorical={false} />);
  expect(screen.queryByText(/covered by|missed by/)).toBeNull();
});

test('historical rows use the same margin field', () => {
  const hist = { display_name: 'ann', result: 'win', margin: 27.5, picked_team: 'Utah -5.5', canonical_team: 'Utah', home_team: 'UCLA Bruins', away_team: 'Utah Utes' };
  render(<PickDetail pick={hist} isHistorical />);
  expect(screen.getByText('covered by 27.5')).toBeTruthy();
});

test('a pick on a canceled game says it was voided, with no margin', () => {
  render(<PickDetail pick={live({ result: 'void', margin: null, game_status: 'scheduled' })} isHistorical={false} />);
  expect(screen.getByText('void — game canceled')).toBeTruthy();
  expect(screen.queryByText(/covered by|missed by/)).toBeNull();
});
