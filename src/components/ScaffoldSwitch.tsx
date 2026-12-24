import { useUiStore } from '../store/useUiStore';

/** The on/off switch for the scaffolding AI skills, shared by the chat and the editor. */
export function ScaffoldSwitch({ busy = false, onToggle }: { busy?: boolean; onToggle?: (on: boolean) => void }) {
    const enabled = useUiStore(s => s.scaffoldsEnabled);
    const setEnabled = useUiStore(s => s.setScaffoldsEnabled);
    return (
        <button
            type="button"
            role="switch"
            aria-checked={enabled}
            className="scaffold-switch"
            onClick={() => { onToggle?.(!enabled); setEnabled(!enabled); }}
            // The condition is stamped on every logged event, so it can't change mid-run.
            disabled={busy}
            title={busy
                ? 'Wait for the reply to finish'
                : enabled ? 'Turn off the scaffolding AI skills' : 'Turn on the scaffolding AI skills'}
        >
            <span className="scaffold-switch-track"><span className="scaffold-switch-thumb" /></span>
            Scaffolding skills
        </button>
    );
}
