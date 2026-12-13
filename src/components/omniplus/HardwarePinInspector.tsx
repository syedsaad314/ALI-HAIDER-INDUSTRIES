"use client";
import React from 'react';
import { LoomClientState, HardwarePinHistoryItem } from '../../types';
import { Cpu, Network, Radio, History } from 'lucide-react';

interface HardwarePinInspectorProps {
  loom: LoomClientState;
}

type PinHistoryEntry = HardwarePinHistoryItem & { state?: number; ms?: number };

export const HardwarePinInspector: React.FC<HardwarePinInspectorProps> = ({ loom }) => {
  const diag = loom.hardwareDiagnostics;
  const pinData = diag?.pins || diag?.optocouplerPins;

  // STRICT ZERO-MOCK: If no real hardware diagnostics received from device, show honest empty state
  if (!diag || !pinData) {
    return (
      <div className="bg-[#1e293b] p-6 sm:p-8 rounded-2xl text-center text-slate-300 border border-slate-700 max-w-2xl mx-auto shadow-md">
        <div className="w-12 h-12 rounded-xl bg-slate-800 text-blue-400 flex items-center justify-center mx-auto mb-3 border border-slate-700">
          <Radio size={20} strokeWidth={1.75} />
        </div>
        <h3 className="font-mono text-sm sm:text-base font-semibold text-white mb-1">
          No pin telemetry reported
        </h3>
        <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
          Hardware node <span className="font-mono text-blue-400 font-semibold">{loom.machineId}</span>{' '}
          ({loom.deviceId || 'Ethernet'}) has not transmitted raw XP_CBMP_P9 optocoupler transitions yet.
        </p>
      </div>
    );
  }

  const rawHistory: PinHistoryEntry[] = pinData.rawPinHistory || [];
  const gpioMap: Record<string, string> = {
    PI_STRT: 'GPIO 36',
    PI_PP: 'GPIO 4 [PCNT]',
    PI_WD: 'GPIO 32',
    PI_FD: 'GPIO 33',
    PI_LD: 'GPIO 35',
    PI_RES: 'GPIO 39',
  };

  const pins = [
    {
      id: 'PI_STRT',
      pinNum: `IN1 -> ${gpioMap.PI_STRT}`,
      name: 'Run / Stop Status',
      active: Boolean(pinData.piStrt),
      description: `Drive enable optocoupler input (${gpioMap.PI_STRT})`,
      activeColor: 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60',
      inactiveColor: 'bg-slate-900/60 text-slate-500 border-slate-800',
    },
    {
      id: 'PI_PP',
      pinNum: `IN2 -> ${gpioMap.PI_PP}`,
      name: 'Pick Pulse (Beat-Up)',
      active: Boolean(pinData.piPp),
      description: `ESP32 Hardware PCNT 1:1 counter (${gpioMap.PI_PP}, glitch-filtered)`,
      activeColor: 'bg-slate-800 text-slate-200 border-slate-600',
      inactiveColor: 'bg-slate-900/60 text-slate-500 border-slate-800',
    },
    {
      id: 'PI_WD',
      pinNum: `IN3 -> ${gpioMap.PI_WD}`,
      name: 'Warp Stop Trigger',
      active: Boolean(pinData.piWd),
      description: `Warp drop wire bus contact closure (${gpioMap.PI_WD})`,
      activeColor: 'bg-red-950/70 text-red-300 border-red-700/60',
      inactiveColor: 'bg-slate-900/60 text-slate-500 border-slate-800',
    },
    {
      id: 'PI_FD',
      pinNum: `IN4 -> ${gpioMap.PI_FD}`,
      name: 'Filling (Weft) Stop',
      active: Boolean(pinData.piFd),
      description: `FD1/FD2 optical sensor arrival check (${gpioMap.PI_FD})`,
      activeColor: 'bg-amber-950/70 text-amber-300 border-amber-700/60',
      inactiveColor: 'bg-slate-900/60 text-slate-500 border-slate-800',
    },
    {
      id: 'PI_LD',
      pinNum: `IN5 -> ${gpioMap.PI_LD}`,
      name: 'Leno / Selvedge Stop',
      active: Boolean((pinData as { piLd?: boolean }).piLd ?? diag.optocouplerPins?.piLd),
      description: `Selvedge / leno yarn break channel (${gpioMap.PI_LD})`,
      activeColor: 'bg-purple-950/70 text-purple-300 border-purple-700/60',
      inactiveColor: 'bg-slate-900/60 text-slate-500 border-slate-800',
    },
    {
      id: 'PI_RES',
      pinNum: `IN6 -> ${gpioMap.PI_RES}`,
      name: 'Auxiliary / Fault Reset',
      active: Boolean((pinData as { piRes?: boolean }).piRes ?? diag.optocouplerPins?.piRes),
      description: `Spare isolated optocoupler input (${gpioMap.PI_RES})`,
      activeColor: 'bg-blue-950/70 text-blue-300 border-blue-700/60',
      inactiveColor: 'bg-slate-900/60 text-slate-500 border-slate-800',
    },
  ];

  return (
    <div className="bg-[#1e293b] text-slate-200 p-3.5 sm:p-5 rounded-2xl border border-slate-700 shadow-md space-y-4 select-none">
      {/* Header: Node Identity & Audit Badge */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-slate-700 gap-2">
        <div className="flex items-center gap-2.5">
          <div className="h-9 w-9 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center text-slate-300 shadow-sm flex-shrink-0">
            <Cpu size={18} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-mono text-sm sm:text-base font-semibold text-white tracking-tight leading-tight">
                XP_CBMP_P9 Hardware Pin Inspector
              </h3>
              <span className="text-[10px] font-mono font-medium px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                Live
              </span>
            </div>
            <p className="text-[11px] text-slate-400">
              Direct physical optocoupler states from WT32-ETH01 tapping Picanol 15-pin D-SUB port.
            </p>
          </div>
        </div>

        {/* Network & Node Telemetry Badge */}
        <div className="flex items-center gap-2 text-xs font-mono self-start sm:self-auto">
          <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-300 flex items-center gap-1.5">
            <Network size={12} className="text-slate-400" />
            <span>{diag.ipAddress || '—'}</span>
          </span>
          <span className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-400 text-[10px]">
            {diag.macAddress || loom.deviceId}
          </span>
        </div>
      </div>

      {/* 6-Channel v1.4 Optocoupled Pins Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
        {pins.map((pin) => (
          <div
            key={pin.id}
            className={`p-3 rounded-xl border transition-colors ${
              pin.active
                ? 'bg-slate-900/90 border-slate-600 shadow-sm'
                : 'bg-slate-900/50 border-slate-800/80'
            }`}
          >
            <div className="flex items-center justify-between mb-1.5">
              <span className="font-mono font-semibold text-xs text-white">{pin.id}</span>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-mono font-medium border ${
                  pin.active ? pin.activeColor : pin.inactiveColor
                }`}
              >
                {pin.active ? 'High (1)' : 'Low (0)'}
              </span>
            </div>

            <div className="text-[11px] font-medium text-slate-200">{pin.name}</div>
            <div className="text-[10px] font-mono text-slate-400 mt-0.5">{pin.pinNum}</div>
            <p className="text-[10px] text-slate-400 mt-1 leading-snug">{pin.description}</p>
          </div>
        ))}
      </div>

      {/* Verified Edge Transition History */}
      <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <History size={14} className="text-blue-400" />
            <span>Raw Pin Transition Evidence</span>
          </div>
          <span className="text-[10px] font-mono text-slate-400">
            {rawHistory.length} recorded edge events
          </span>
        </div>

        {rawHistory.length === 0 ? (
          <p className="text-xs text-slate-500 font-mono py-2 text-center">
            No transition edge events recorded for active running state.
          </p>
        ) : (
          <div className="overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <table className="w-full text-left font-mono text-[11px] min-w-[400px]">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[10px]">
                  <th className="pb-1.5 px-2 whitespace-nowrap">Signal Pin</th>
                  <th className="pb-1.5 px-2 whitespace-nowrap">GPIO Mapping</th>
                  <th className="pb-1.5 px-2 whitespace-nowrap">Logic Level</th>
                  <th className="pb-1.5 px-2 whitespace-nowrap">Stop Offset</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-slate-300">
                {rawHistory.map((item, idx) => {
                  const level = item.level ?? item.state ?? 0;
                  const offset = item.offsetMsFromStop ?? item.ms ?? 0;
                  return (
                    <tr key={idx} className="hover:bg-slate-800/40">
                      <td className="py-1.5 px-2 font-semibold text-white whitespace-nowrap">
                        {item.pin}
                      </td>
                      <td className="py-1.5 px-2 text-slate-400 whitespace-nowrap">
                        {gpioMap[item.pin] ?? 'GPIO Auxiliary'}
                      </td>
                      <td className="py-1.5 px-2 whitespace-nowrap">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[9px] font-semibold ${
                            level === 1
                              ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {level === 1 ? 'HIGH (1)' : 'LOW (0)'}
                        </span>
                      </td>
                      <td className="py-1.5 font-semibold tabular-nums">
                        <span
                          className={
                            offset < 0
                              ? 'text-amber-400'
                              : offset === 0
                                ? 'text-red-400'
                                : 'text-blue-400'
                          }
                        >
                          {offset > 0 ? `+${offset}ms` : `${offset}ms`}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
