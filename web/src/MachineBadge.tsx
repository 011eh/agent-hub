import type { CSSProperties } from "react";
import type { MachineMeta } from "./model";
import { builtInMachineIcons, defaultMachineColor } from "./model";
import { Icon } from "./icons";
import { text } from "./strings";

type BuiltIn = typeof builtInMachineIcons[number];

/** Settings label, then the operating system hostname, then the stable machine key. */
export function machineDisplayName(machine: MachineMeta | undefined, name = ""): string {
  return machine?.label?.trim() || machine?.hostname || machine?.name || name;
}

export function machineColor(machine: MachineMeta): string {
  return machine.color || defaultMachineColor(machine.name, machine.local === true);
}

/** Class and inline style that set --machine-color for presets and #rrggbb values alike. */
export function machineColorProps(machine: MachineMeta): { className: string; style?: CSSProperties } {
  const color = machineColor(machine);
  return color.startsWith("#") ? { className: "machine-color", style: { "--machine-color": color } as CSSProperties } : { className: `machine-color machine-color-${color}` };
}

export function MachineIcon({ machine, size = 14 }: { machine: MachineMeta; size?: number }) {
  const icon = machine.icon || machine.device || (machine.local ? "desktop" : "server");
  return builtInMachineIcons.includes(icon as BuiltIn)
    ? <Icon name={icon as BuiltIn} size={size} className="machine-icon" />
    : <b className="machine-icon machine-badge-text-icon" aria-hidden="true">{icon}</b>;
}

export function MachineBadge({ machine, compact = false }: { machine?: MachineMeta; compact?: boolean }) {
  if (!machine) return null;
  const label = machineDisplayName(machine);
  const title = [label, machine.local ? undefined : text.machineRemote, machine.hostname !== label ? machine.hostname : undefined, !machine.local && machine.name !== label ? machine.name : undefined].filter(Boolean).join(" · ");
  const color = machineColorProps(machine);
  return <span className={`machine-badge ${color.className} ${machine.local ? "is-local" : "is-remote"} ${compact ? "is-compact" : ""}`} style={color.style} title={title} aria-label={title}>
    <MachineIcon machine={machine} size={compact ? 13 : 14} />
    <span>{label}</span>
  </span>;
}
