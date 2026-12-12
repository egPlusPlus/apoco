import { screenLabel, SCREENS, type Screen } from './screens';
import './Sidebar.css';

function IconPaths({ screen }: { screen: Screen }) {
  switch (screen) {
    case 'home':
      return <path d="M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" />;
    case 'courses':
      return <path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM4 21V5M8 7h7" />;
    case 'notes':
      return <path d="M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h5" />;
    case 'review':
      return <path d="M20 12a8 8 0 1 1-3-6.2M20 4v5h-5" />;
    case 'agents':
      return <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5" />;
    case 'settings':
      return (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" />
        </>
      );
  }
}

function Icon({ screen }: { screen: Screen }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <IconPaths screen={screen} />
    </svg>
  );
}

interface NavProps {
  current: Screen;
  onSelect: (screen: Screen) => void;
}

function Item({ screen, current, onSelect }: NavProps & { screen: Screen }) {
  return (
    <li>
      <button
        type="button"
        className="nav-item"
        aria-current={screen === current ? 'page' : undefined}
        onClick={() => {
          onSelect(screen);
        }}
      >
        <Icon screen={screen} />
        {screenLabel(screen)}
      </button>
    </li>
  );
}

/** Agents shows only in Builder mode. Settings sits apart at the foot of the sidebar, as in a Mac app; the rest stack at the top. */
export function Sidebar({ current, onSelect, builder }: NavProps & { builder: boolean }) {
  const top = SCREENS.filter((s) => s !== 'settings' && (builder || s !== 'agents'));
  return (
    <nav className="sidebar" aria-label="Sidebar">
      <p className="brand">Apoco</p>
      <ul className="nav-list">
        {top.map((screen) => (
          <Item key={screen} screen={screen} current={current} onSelect={onSelect} />
        ))}
      </ul>
      <ul className="nav-list nav-foot">
        <Item screen="settings" current={current} onSelect={onSelect} />
      </ul>
    </nav>
  );
}
