"use client";
import React, { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { isSupabaseEnabled, supabase } from '@/lib/supabase';
import { Login } from '@/views/Login';

export const AuthGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [session, setSession] = useState<Session | null | undefined>(() =>
    !isSupabaseEnabled || !supabase ? null : undefined,
  );

  useEffect(() => {
    if (!isSupabaseEnabled || !supabase) {
      return;
    }

    let active = true;
    const client = supabase;

    void client.auth.getSession().then(({ data }) => {
      if (active) {
        setSession(data.session ?? null);
      }
    });

    const { data: listener } = client.auth.onAuthStateChange((_event, nextSession) => {
      if (active) {
        setSession(nextSession ?? null);
      }
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  // Local LAN / Offline mode bypasses Supabase Cloud Auth transparently
  if (!isSupabaseEnabled || !supabase) {
    return <>{children}</>;
  }

  if (session === undefined) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center p-4" role="status" aria-live="polite">
        <div className="text-center space-y-2">
          <div className="w-8 h-8 border-2 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-xs font-mono text-slate-300">Verifying SCADA session...</p>
        </div>
      </div>
    );
  }

  if (session === null) {
    return <Login />;
  }

  return <>{children}</>;
};
