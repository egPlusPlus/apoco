'use client';

import { useState } from 'react';
import { HomeScreen } from './HomeScreen';
import { HOME, screenLabel, type Screen } from './screens';
import { SettingsScreen } from './SettingsScreen';
import { Sidebar } from './Sidebar';

/** A titled, empty screen; later features fill each one in. */
function Placeholder({ screen }: { screen: Exclude<Screen, 'home' | 'settings'> }) {
  return <h1>{screenLabel(screen)}</h1>;
}

function Current({ screen, onSelect }: { screen: Screen; onSelect: (s: Screen) => void }) {
  switch (screen) {
    case 'home':
      return (
        <HomeScreen
          onOpenSettings={() => {
            onSelect('settings');
          }}
        />
      );
    case 'settings':
      return <SettingsScreen />;
    default:
      return <Placeholder screen={screen} />;
  }
}

export default function App() {
  const [screen, setScreen] = useState<Screen>(HOME);

  return (
    <div className="shell">
      <Sidebar current={screen} onSelect={setScreen} />
      <main>
        <Current screen={screen} onSelect={setScreen} />
      </main>
    </div>
  );
}
