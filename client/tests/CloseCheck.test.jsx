import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const api = { getCloseCheck: vi.fn() };
vi.mock('../api/index.js', () => ({ api }));

const { default: CloseCheck } = await import('../components/CloseCheck.jsx');
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const report = (over) => ({ season: 2026, source: 'live', picks: 105, weeks: 13, findings: [], summary: { errors: 0, warnings: 0, notes: 0 }, ...over });

test('a clean season says so', async () => {
  api.getCloseCheck.mockResolvedValue(report());
  render(<CloseCheck season={2026} />);
  await screen.findByText(/105 picks across 13 weeks check out/);
});

test('shows each finding with its count and the picks involved', async () => {
  api.getCloseCheck.mockResolvedValue(report({
    findings: [
      { level: 'error', code: 'grade_mismatch', text: "The stored result differs from a regrade against the game's line",
        items: [{ id: 33, who: 'SammyBigBeans', week: 2, pick: 'Illinois State Redbirds -3', stored: 'loss', expected: 'win' }] },
      { level: 'note', code: 'after_lock', text: 'Created after the game locked (a late or backfilled pick)',
        items: [{ id: 39, who: 'Tanner', week: 2, pick: 'Under 48.5', by_admin_tool: true }, { id: 40, who: 'Jobin69', week: 2, pick: 'Syracuse Orange -3.5', by_admin_tool: false }] },
    ],
    summary: { errors: 1, warnings: 0, notes: 2 },
  }));
  render(<CloseCheck season={2026} />);
  await screen.findByText(/differs from a regrade/);
  expect(screen.getByText(/SammyBigBeans.*wk 2.*Illinois State Redbirds -3.*stored loss, line says win/)).toBeTruthy();
  expect(screen.getByText(/Created after the game locked/)).toBeTruthy();
  expect(screen.getAllByText(/Tanner|Jobin69/).length).toBe(2);
  expect(screen.getByText(/Tanner.*added with the admin tool/)).toBeTruthy();
  expect(screen.getByText(/Jobin69/).textContent).not.toMatch(/admin tool/);
  expect(screen.queryByText(/check out/)).toBeNull(); // not "all clear"
});

test('reports the summary upward so the close button can mention it', async () => {
  const onResult = vi.fn();
  api.getCloseCheck.mockResolvedValue(report({ summary: { errors: 2, warnings: 1, notes: 0 }, findings: [{ level: 'error', code: 'x', text: 'Broken', items: [{ id: 1, who: 'a', week: 1, pick: 'p' }] }] }));
  render(<CloseCheck season={2026} onResult={onResult} />);
  await waitFor(() => expect(onResult).toHaveBeenCalledWith({ errors: 2, warnings: 1, notes: 0 }));
});

test('re-checks when the season changes, and says so if it fails', async () => {
  api.getCloseCheck.mockResolvedValueOnce(report()).mockRejectedValueOnce(new Error('Server error'));
  const { rerender } = render(<CloseCheck season={2026} />);
  await screen.findByText(/check out/);
  rerender(<CloseCheck season={2025} />);
  await screen.findByText(/Couldn't run the check: Server error/);
  expect(api.getCloseCheck).toHaveBeenLastCalledWith(2025);
});
