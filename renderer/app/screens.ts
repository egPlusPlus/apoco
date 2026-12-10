/** The screens the sidebar can switch between, in sidebar order. Agents shows in Builder mode. */
export const SCREENS = ['home', 'courses', 'notes', 'review', 'agents', 'settings'] as const;
export type Screen = (typeof SCREENS)[number];

export const HOME: Screen = 'home';

/** The sidebar label for a screen. The switch is exhaustive, so a new screen must get a label. */
export function screenLabel(screen: Screen): string {
  switch (screen) {
    case 'home':
      return 'Home';
    case 'courses':
      return 'Courses';
    case 'notes':
      return 'Notes';
    case 'review':
      return 'Review';
    case 'agents':
      return 'Agents';
    case 'settings':
      return 'Settings';
  }
}
