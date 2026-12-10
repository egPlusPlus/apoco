'use client';

import { useEffect, useState } from 'react';
import type { KeyStatus } from '../../src/shared/ipc';
import { mainArea, type KeyView } from '../../src/shared/keyGate';
import { HomeScreen } from './HomeScreen';
import { KeyGate, loadKeyView } from './KeyGate';
import { HOME, screenLabel, type Screen } from './screens';
import { SettingsScreen } from './SettingsScreen';
import { Sidebar } from './Sidebar';

/** A titled, empty screen; later features fill each one in. */
function Placeholder({ screen }: { screen: Exclude<Screen, 'home' | 'settings'> }) {
  return <h1>{screenLabel(screen)}</h1>;
}

interface CurrentProps {
  screen: Screen;
  keyView: KeyView;
  onKeyStatus: (status: KeyStatus) => void;
}

function Current({ screen, keyView, onKeyStatus }: CurrentProps) {
  switch (screen) {
    case 'home':
      return <HomeScreen />;
    case 'settings':
      return <SettingsScreen keyView={keyView} onKeyStatus={onKeyStatus} />;
    default:
      return <Placeholder screen={screen} />;
  }
}

export default function App() {
  const [screen, setScreen] = useState<Screen>(HOME);
  // The one copy of the key's status in the window; Settings reports every change to it here.
  const [keyView, setKeyView] = useState<KeyView>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    void loadKeyView().then((view) => {
      if (live) setKeyView(view);
    });
    return () => {
      live = false;
    };
  }, []);

  const area = mainArea(keyView, screen === 'settings');

  return (
    <div className="shell">
      <Sidebar current={screen} onSelect={setScreen} />
      <main>
        {area === 'gate' && (
          <KeyGate
            onOpenSettings={() => {
              setScreen('settings');
            }}
          />
        )}
        {area === 'screen' && (
          <Current
            screen={screen}
            keyView={keyView}
            onKeyStatus={(status) => {
              setKeyView({ kind: 'known', status });
            }}
          />
        )}
      </main>
    </div>
  );
}
