import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { ObserverDispatcher, type StreamObserver } from './observer.js';
import { capturingLogger } from './test-helpers.js';

/** Every hook on `StreamObserver`. Kept in sync by the shape test below. */
const HOOKS = [
  'onConnected',
  'onDisconnected',
  'onEvent',
  'onReconnectAttempt',
  'onFallback',
  'onQuarantined',
] as const;

describe('ObserverDispatcher', () => {
  it('forwards each hook with its arguments', () => {
    const calls: string[] = [];
    const expiry = new Date('2026-07-28T12:00:00Z');
    const observer: StreamObserver = {
      onConnected: () => calls.push('connected'),
      onDisconnected: (cause) => calls.push(`disconnected:${String(cause)}`),
      onEvent: (name) => calls.push(`event:${name}`),
      onReconnectAttempt: (attempt) => calls.push(`attempt:${String(attempt)}`),
      onFallback: (reason) => calls.push(`fallback:${reason}`),
      onQuarantined: (reason, at) => calls.push(`quarantined:${reason}:${at.toISOString()}`),
    };
    const dispatcher = new ObserverDispatcher(observer, capturingLogger());

    dispatcher.connected();
    dispatcher.disconnected(null);
    dispatcher.event('flag.toggled');
    dispatcher.reconnectAttempt(2);
    dispatcher.fallback('max-errors');
    dispatcher.quarantined('abuse', expiry);

    expect(calls).toEqual([
      'connected',
      'disconnected:null',
      'event:flag.toggled',
      'attempt:2',
      'fallback:max-errors',
      'quarantined:abuse:2026-07-28T12:00:00.000Z',
    ]);
  });

  it('tolerates an observer that implements nothing', () => {
    const dispatcher = new ObserverDispatcher({}, capturingLogger());
    expect(() => {
      dispatcher.connected();
      dispatcher.event('resync');
    }).not.toThrow();
  });

  /**
   * The reason the guard exists. These calls happen inside an `EventEmitter` data
   * handler on the SSE response, with nothing on the stack to catch anything: an
   * escaping throw is an uncaught exception, and Node's default response to that is
   * to terminate the process. A consumer's bug in a telemetry callback would take
   * the whole application down.
   */
  it.each(HOOKS)('absorbs a throw from %s and keeps going', (hook) => {
    const logger = capturingLogger();
    const observer = {
      [hook]: () => {
        throw new Error('consumer bug');
      },
    } as StreamObserver;
    const dispatcher = new ObserverDispatcher(observer, logger);

    expect(() => {
      dispatcher.connected();
      dispatcher.disconnected(new Error('transport'));
      dispatcher.event('resync');
      dispatcher.reconnectAttempt(1);
      dispatcher.fallback('rate-limited');
      dispatcher.quarantined('abuse', new Date());
    }).not.toThrow();

    // Absorbed is only half of it - the OpenTelemetry error-handling specification
    // requires a suppressed error to be reported, so the consumer can find their bug.
    const errors = logger.records.filter((r) => r.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/observer callback threw/);
    expect(errors[0]!.fields?.hook).toBe(hook);
    expect(String(errors[0]!.fields?.stack)).toMatch(/consumer bug/);
  });

  it('absorbs a thrown non-Error too', () => {
    const logger = capturingLogger();
    const dispatcher = new ObserverDispatcher(
      {
        // A consumer throwing a non-Error is exactly the case under test.
        onEvent: () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw 'a string, not an Error';
        },
      },
      logger,
    );
    expect(() => dispatcher.event('resync')).not.toThrow();
    expect(logger.dump()).toMatch(/observer callback threw/);
  });

  it('a throwing hook loses only its own event', () => {
    const seen: string[] = [];
    const dispatcher = new ObserverDispatcher(
      {
        onEvent: (name) => {
          if (name === 'bad') throw new Error('boom');
          seen.push(name);
        },
      },
      capturingLogger(),
    );
    dispatcher.event('first');
    dispatcher.event('bad');
    dispatcher.event('third');
    expect(seen).toEqual(['first', 'third']);
  });
});

/**
 * Shape guard.
 *
 * A guard nothing prevents you from bypassing is a convention, not a guarantee: one
 * `this.observer.onEvent?.()` written directly at a new call site restores the
 * process-terminating behaviour, and no test of *behaviour* would notice. So the
 * build fails instead.
 */
describe('observer call-site enforcement', () => {
  it('only observer.ts touches a StreamObserver hook directly', () => {
    const offenders: string[] = [];
    const dir = path.dirname(new URL(import.meta.url).pathname);

    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.ts')) continue;
      // observer.ts owns the guard; test files construct observers to exercise it.
      if (file === 'observer.ts' || file.endsWith('.test.ts') || file === 'test-helpers.ts') {
        continue;
      }
      const fullPath = path.join(dir, file);
      const source = ts.createSourceFile(
        file,
        fs.readFileSync(fullPath, 'utf8'),
        ts.ScriptTarget.ES2022,
        true,
      );
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && isHookName(node.name.text)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          offenders.push(`${file}:${String(line + 1)} → .${node.name.text}`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(source, visit);
    }

    expect(offenders).toEqual([]);
  });

  it('the hook list matches the interface, so the guard cannot silently miss one', () => {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const source = ts.createSourceFile(
      'observer.ts',
      fs.readFileSync(path.join(dir, 'observer.ts'), 'utf8'),
      ts.ScriptTarget.ES2022,
      true,
    );
    const declared: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isInterfaceDeclaration(node) &&
        node.name.text === 'StreamObserver'
      ) {
        for (const member of node.members) {
          if (member.name !== undefined && ts.isIdentifier(member.name)) {
            declared.push(member.name.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(source, visit);

    expect(declared.sort()).toEqual([...HOOKS].sort());
  });
});

function isHookName(name: string): boolean {
  return (HOOKS as readonly string[]).includes(name);
}
