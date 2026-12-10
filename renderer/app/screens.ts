/** The screens the sidebar can switch between, in sidebar order. */
export const SCREENS = ['home', 'courses', 'notes', 'review', 'settings'] as const;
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
    case 'settings':
      return 'Settings';
  }
}
