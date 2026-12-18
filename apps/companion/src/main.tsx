import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.js";
import "./index.css";

interface ErrorBoundaryState {
  errorMessage: string | null;
}

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  public override state: ErrorBoundaryState = { errorMessage: null };

  public static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  public override render() {
    if (this.state.errorMessage) {
      return (
        <div style={{ padding: "24px", fontFamily: "system-ui, sans-serif", color: "#18181b" }}>
          <h2 style={{ fontSize: "18px", fontWeight: 700, marginBottom: "8px" }}>
            Lobo Companion hit a startup error
          </h2>
          <p style={{ fontSize: "14px", color: "#52525b", marginBottom: "12px" }}>
            {this.state.errorMessage}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: "8px 14px",
              borderRadius: "8px",
              background: "#09090b",
              color: "#ffffff",
              border: "none",
              fontSize: "13px",
            }}
          >
            Reload App
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Failed to find the root element");
}

window.addEventListener("error", (ev) => {
  if (rootElement.childElementCount === 0 && ev.message) {
    rootElement.innerText = `Lobo startup error: ${ev.message}`;
  }
});

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
);
