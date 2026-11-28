import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { Sidebar } from '../components/layout/Sidebar';
import { useAuthStore } from '../store/authStore';

const renderAs = (role: 'mission_commander' | 'spectrum_analyst') => {
  useAuthStore.setState({ stage: 'authenticated', user: { name: 'Test', role } });
  render(<MemoryRouter><Sidebar /></MemoryRouter>);
};
describe('role-based navigation', () => {
  it('shows Settings to the commander only', () => {
    renderAs('mission_commander');
    expect(screen.getByRole('link', { name: /Settings/ })).toBeInTheDocument();
  });
  it('hides Settings from the analyst but keeps RF Intelligence', () => {
    renderAs('spectrum_analyst');
    expect(screen.queryByRole('link', { name: /Settings/ })).toBeNull();
    expect(screen.getByRole('link', { name: /RF Intelligence/ })).toBeInTheDocument();
  });
});
