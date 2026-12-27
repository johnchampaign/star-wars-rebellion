import React from 'react';
import ReactDOM from 'react-dom/client';
import { UpdateBanner, SplashScreen } from 'digital-boardgame-framework/client';
import App from './App';
import { readOnlineInvite } from './online/gameClient';
import './styles.css';
import { installArtRetry } from './play/unitImages';

installArtRetry();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* Not over the turn-email settings (#924): that visitor came to stop an email. */}
    {!readOnlineInvite()?.remindersOnly && <SplashScreen title="Star Wars: Rebellion" appId="rebellion" />}
    <App />
    {/* Renders nothing unless a newer build is live — polls /version.json and
        compares against the SHA baked in at build time. Mounted once at the
        root so it covers every route/tab. */}
    <UpdateBanner currentBuild={__DBF_BUILD_ID__} />
  </React.StrictMode>
);
