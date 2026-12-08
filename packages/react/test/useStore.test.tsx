// @vitest-environment jsdom
import { createStore, type Store } from "@semantic-interceptor/state";
import { act, render, screen } from "@testing-library/react";
import { StrictMode, startTransition, useDeferredValue } from "react";
import { describe, expect, it } from "vitest";
import { StoreProvider, useStore, useStoreFrom } from "../src/index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface State {
  counter: number;
  label: string;
}
type Counts = { renders: number };

const rules = {
  state: [
    { path: "counter", op: "sum" as const },
    { path: "label", op: "last" as const },
  ],
};

function makeStore(): Store<State> {
  return createStore<State>({ counter: 0, label: "start" }, rules, { mode: "ci" });
}

function Counter({ counts }: { counts: Counts }) {
  counts.renders += 1;
  const n = useStore((s: State) => s.counter);
  return <p>count {n}</p>;
}

function Label({ store, counts }: { store: Store<State>; counts: Counts }) {
  counts.renders += 1;
  return <span>{useStoreFrom(store, (s) => s.label)}</span>;
}

function View({ store }: { store: Store<State> }) {
  const n = useStoreFrom(store, (s) => s.counter);
  const deferred = useDeferredValue(n);
  const label = useStoreFrom(store, (s) => s.label);
  return (
    <p>
      {label}:{n}:{deferred}
    </p>
  );
}

function NoProvider() {
  useStore((s: unknown) => s);
  return null;
}

describe("useStore", () => {
  it("renders once per flush however many updates were made", async () => {
    const store = makeStore();
    const counts = { renders: 0 };
    render(
      <StoreProvider store={store}>
        <Counter counts={counts} />
      </StoreProvider>,
    );
    expect(counts.renders).toBe(1);
    await act(async () => {
      for (let i = 0; i < 1000; i++) store.update("counter", 1);
    });
    expect(screen.getByText("count 1000")).toBeTruthy();
    expect(counts.renders).toBe(2);
  });

  it("only re-renders components whose selected value changed", async () => {
    const store = makeStore();
    const counts = { renders: 0 };
    render(<Label store={store} counts={counts} />);
    await act(async () => {
      store.update("counter", 5);
    });
    expect(counts.renders).toBe(1);
    await act(async () => {
      store.update("label", "next");
    });
    expect(counts.renders).toBe(2);
    expect(screen.getByText("next")).toBeTruthy();
  });

  it("stays consistent under concurrent rendering (transitions, deferred values, strict mode)", async () => {
    const store = makeStore();
    render(
      <StrictMode>
        <View store={store} />
      </StrictMode>,
    );
    await act(async () => {
      startTransition(() => {
        for (let i = 0; i < 100; i++) store.update("counter", 1);
        store.update("label", "t");
      });
    });
    await act(async () => {
      store.update("counter", 1);
    });
    expect(screen.getByText("t:101:101")).toBeTruthy();
  });

  it("throws a clear error without a provider", () => {
    const orig = console.error;
    console.error = () => undefined;
    try {
      expect(() => render(<NoProvider />)).toThrow(/StoreProvider/);
    } finally {
      console.error = orig;
    }
  });
});
