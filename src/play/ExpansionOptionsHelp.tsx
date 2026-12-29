// What the Rise of the Empire checkboxes do (#936). Shown under them both when
// starting a game against the AI and when creating an online game.

const line: React.CSSProperties = { margin: '2px 0' };

export function ExpansionOptionsHelp() {
  return (
    <details style={{ marginTop: 6, color: '#99a', fontSize: 12, lineHeight: 1.4, maxWidth: 460 }}>
      <summary style={{ cursor: 'pointer' }}>What do these options do?</summary>
      <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
        <li style={line}><b>RoE units</b>: both sides start with and can build the expansion's units (TIE
          Striker, Rebel Vanguard and so on). Unticked, both sides start with and build only base-game units; the
          expansion's leaders and cards stay in the game.</li>
        <li style={line}><b>Base-game setup units</b>: both sides start with the base game's forces, but can
          still build the expansion's units during the game. A popular variant, not an official rule.</li>
        <li style={line}><b>Cinematic Combat</b>: each side picks one advanced tactic card per round of battle,
          instead of drawing tactic cards.</li>
      </ul>
    </details>
  );
}
