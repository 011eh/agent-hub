import type { CSSProperties } from "react";
import type { MachineMeta } from "./model";
import { builtInMachineIcons, defaultMachineColor } from "./model";
import { Icon } from "./icons";
import { text } from "./strings";

type BuiltIn = typeof builtInMachineIcons[number];

/** Settings label, then the configured machine name. */
export function machineDisplayName(machine: MachineMeta | undefined, name = ""): string {
  return machine?.label?.trim() || machine?.name || name;
}

/** "本机 · Windows · 台式机" style secondary text. */
export function machineDetail(machine: MachineMeta | undefined): string {
  if (!machine) return "";
  return [machine.local ? text.local : undefined, machine.os && machine.os !== "other" ? text.osNames[machine.os] : undefined, machine.device ? text.deviceNames[machine.device] : undefined].filter(Boolean).join(" · ");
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
  const title = [label, machine.local ? text.machineLocal : text.machineRemote, machine.hostname !== label ? machine.hostname : undefined].filter(Boolean).join(" · ");
  const color = machineColorProps(machine);
  return <span className={`machine-badge ${color.className} ${machine.local ? "is-local" : "is-remote"} ${compact ? "is-compact" : ""}`} style={color.style} title={title} aria-label={title}>
    <MachineIcon machine={machine} size={compact ? 13 : 14} />
    <span>{label}</span>
    {!compact && !machine.local ? <small>{text.machineRemote}</small> : null}
  </span>;
}
