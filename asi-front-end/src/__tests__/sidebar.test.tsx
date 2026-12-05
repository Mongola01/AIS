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
  it('hides Settings from the analyst but keeps Detections', () => {
    renderAs('spectrum_analyst');
    expect(screen.queryByRole('link', { name: /Settings/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Detections/ })).toBeInTheDocument();
  });
  it('groups navigation and offers a labelled sign-out button', () => {
    renderAs('mission_commander');
    expect(screen.getByRole('list', { name: 'Operations' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Aircraft/ })).toHaveAttribute('href', '/fleet');
    expect(screen.getByRole('link', { name: /Events/ })).toHaveAttribute('href', '/events');
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });
});
