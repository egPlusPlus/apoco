'use client';

import { useEffect, useState } from 'react';
import { BuilderModeSchema } from '../../src/shared/agentsIpc';
import type { KeyStatus } from '../../src/shared/ipc';
import {
  mainArea,
  takePushedStatus,
  takeStatusAnswer,
  type KeyView,
} from '../../src/shared/keyGate';
import { AgentsScreen } from './AgentsScreen';
import { HomeScreen } from './HomeScreen';
import { KeyGate, watchKeyChanges, watchKeyView } from './KeyGate';
import { NotesScreen } from './NotesScreen';
import { HOME, screenLabel, type Screen } from './screens';
import { SettingsScreen } from './SettingsScreen';
import { Sidebar } from './Sidebar';
import './page.css';

/** A titled, empty screen; later features fill each one in. */
function Placeholder({
  screen,
}: {
  screen: Exclude<Screen, 'home' | 'settings' | 'notes' | 'agents'>;
}) {
  return <h1>{screenLabel(screen)}</h1>;
}

interface CurrentProps {
  screen: Screen;
  keyView: KeyView;
  onKeyStatus: (status: KeyStatus) => void;
  onSelect: (s: Screen) => void;
  builder: boolean;
  onBuilder: (on: boolean) => void;
}

function Current({ screen, keyView, onKeyStatus, onSelect, builder, onBuilder }: CurrentProps) {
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
      return (
        <SettingsScreen
          keyView={keyView}
          onKeyStatus={onKeyStatus}
          builder={builder}
          onBuilder={onBuilder}
        />
      );
    case 'agents':
      return <AgentsScreen />;
    case 'notes':
      return <NotesScreen />;
    default:
      return <Placeholder screen={screen} />;
  }
}

export default function App() {
  const [screen, setScreen] = useState<Screen>(HOME);
  // The one copy of the key's status in the window; Settings reports every change to it here.
  const [keyView, setKeyView] = useState<KeyView>({ kind: 'loading' });
  // settings.builder_mode: off until main says otherwise.
  const [builder, setBuilder] = useState(false);

  useEffect(() => {
    window.apoco
      ?.builderMode()
      .then((mode) => {
        setBuilder(BuilderModeSchema.parse(mode).on);
      })
      .catch(() => undefined);
  }, []);

  useEffect(
    () =>
      watchKeyView((view) => {
        setKeyView((prev) => takeStatusAnswer(prev, view));
      }),
    [],
  );
  // A 401 mid-session: main pushes invalid and the gate shows at once (key-04).
  useEffect(
    () =>
      watchKeyChanges((view) => {
        setKeyView((prev) => takePushedStatus(prev, view));
      }),
    [],
  );

  const area = mainArea(keyView, screen === 'settings');

  return (
    <div className="shell">
      <Sidebar current={screen} onSelect={setScreen} builder={builder} />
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
            onSelect={setScreen}
            builder={builder}
            onBuilder={setBuilder}
            onKeyStatus={(status) => {
              setKeyView({ kind: 'known', status });
            }}
          />
        )}
      </main>
    </div>
  );
}
