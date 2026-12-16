import type { CardModel } from "./cardModel";
import { ComposerVariant } from "./Composer";
import { SessionControlFooter, SessionControlProvider } from "./ControlUI";
import { MachineBadge } from "./MachineBadge";
import { machineAllowsSessionControl } from "./controlState";
import { useCatalog } from "./data";
import { locale } from "./strings";
import "./boardDock.css";

const copy = locale === "zh"
  ? { idle: "选择一张卡片后在此回复", reply: "回复", cancel: "取消选中" }
  : { idle: "Select a card to reply here", reply: "Reply to", cancel: "Deselect" };

export function BoardDock({ card, onEscape, onDeselect }: {
  card?: CardModel;
  onEscape?: () => void;
  onDeselect?: () => void;
}) {
  const { sessions, machines, controlAllowed, controlError, connection } = useCatalog();
  const session = card && sessions.find(item => item.sessionId === card.id);
  if (!session) return <div className="board-dock board-dock-empty" role="status">{copy.idle}</div>;

  const machine = machines.find(item => item.name === session.machine);
  const local = machine?.local === true;
  const title = session.title || session.nativeId;
  const allowed = controlAllowed && session.capabilities.control && machineAllowsSessionControl(session, machine);
  return <section className="board-dock" aria-label={`${copy.reply} ${title}`} onKeyDownCapture={event => {
    // Composer consumes Escape. Let its own menus, dialogs and IME handle the key first.
    if (!onEscape || event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !event.currentTarget.contains(event.target as Node) || event.currentTarget.querySelector('[aria-expanded="true"]')) return;
    event.stopPropagation();
    event.preventDefault();
    onEscape();
  }}>
    <header className="board-dock-target">
      <span>{copy.reply}</span>
      <strong title={title}>{title}</strong>
      {!local && <MachineBadge machine={machine} compact />}
      {onDeselect && <button type="button" className="text-button" onClick={onDeselect} aria-label={copy.cancel}>
        <kbd>Esc</kbd> {copy.cancel}
      </button>}
    </header>
    {controlError ? <div className="board-dock-error" role="status">{controlError}</div> :
      <SessionControlProvider mode="board" session={session} allowed={allowed}
        local={local} remoteAllowed={local || machine?.controlAllowed !== false}
        online={connection.state === "connected" && machine?.online !== false && card?.state !== "offline"}>
        <ComposerVariant value="embedded">
          <SessionControlFooter />
        </ComposerVariant>
      </SessionControlProvider>}
  </section>;
}
