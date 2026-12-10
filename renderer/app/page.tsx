'use client';

import { useState } from 'react';
import { HomeScreen } from './HomeScreen';
import { HOME, screenLabel, type Screen } from './screens';
import { Sidebar } from './Sidebar';

/** A titled, empty screen; later features fill each one in. */
function Placeholder({ screen }: { screen: Exclude<Screen, 'home'> }) {
  return <h1>{screenLabel(screen)}</h1>;
}

export default function App() {
  const [screen, setScreen] = useState<Screen>(HOME);

  return (
    <div className="shell">
      <Sidebar current={screen} onSelect={setScreen} />
      <main>{screen === 'home' ? <HomeScreen /> : <Placeholder screen={screen} />}</main>
    </div>
  );
}
