// The app's dialogs' sentences for the person are drawn in the reply's normal white letters (backlog#922): the
// project dialogs, the question when a project cannot be closed, the problem report, the recorder's failure, the update
// bar, a confirmation's text and an empty panel. Each check reads the style the words are drawn in, with the app's real
// stylesheet (test/renderedStyle.ts); the update's raw failure keeps its small red after the sentence. The home screen
// itself (ProjectPicker) is changed by an open pull request, so its sentences wait for it.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../update/updater", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../update/updater")>()),
  checkForUpdate: vi.fn(async () => ({
    version: "0.30.0",
    current_version: "0.29.0",
    notes: "",
    date: "",
  })),
  downloadUpdate: vi.fn(async () => {
    throw new Error("the signature did not match");
  }),
}));

import { useCloseCoordinator } from "../store/closeCoordinator";
import { useProjects } from "../store/projects";
import { applyAppStyles, expectNormalWhite, expectSmallGrey } from "../test/renderedStyle";
import CloseFailedDialog from "./CloseFailedDialog";
import ConfirmDialog from "./ConfirmDialog";
import { NewProjectDialog, OpenProjectDialog } from "./ProjectDialogs";
import RecordDialog from "./RecordDialog";
import ReportProblemDialog from "./ReportProblemDialog";
import { Empty } from "./ui";
import { UpdateBanner } from "./UpdateBanner";

const INITIAL_PROJECTS = useProjects.getState();
const INITIAL_CLOSE = useCloseCoordinator.getState();

beforeEach(() => {
  useProjects.setState({
    projects: [],
    refresh: vi.fn(async () => {}),
    create: vi.fn(async () => {
      throw new Error("the folder is read-only");
    }),
  });
});
afterEach(() => {
  cleanup();
  useProjects.setState(INITIAL_PROJECTS, true);
  useCloseCoordinator.setState(INITIAL_CLOSE, true);
  vi.unstubAllGlobals();
});

describe("the app's dialogs: a sentence for the person is drawn like the reply", () => {
  it("the new project dialog's failure, and the open project dialog's empty list", async () => {
    const view = render(<NewProjectDialog onClose={vi.fn()} onDone={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/Project name/i), {
      target: { value: "my film" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Create$/ }));
    const alert = await screen.findByRole("alert");
    await applyAppStyles();
    expectNormalWhite(alert);
    view.unmount();
    render(<OpenProjectDialog activeId={null} onClose={vi.fn()} onOpen={vi.fn()} />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("No projects yet."));
  });

  it("the question when a project could not be closed", async () => {
    act(() => useCloseCoordinator.getState().setPending({ failedId: "A", target: "B" }));
    render(
      <MemoryRouter>
        <CloseFailedDialog />
      </MemoryRouter>,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^The final save failed/));
  });

  it("the problem report's explanation and its failure to send", async () => {
    render(<ReportProblemDialog open onCancel={vi.fn()} onSubmit={async () => false} />);
    fireEvent.change(screen.getByLabelText("What went wrong?"), {
      target: { value: "the export froze" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
    const alert = await screen.findByRole("alert");
    await applyAppStyles();
    expectNormalWhite(alert);
    expectNormalWhite(screen.getByText(/^Tell us what went wrong/));
  });

  it("the recorder's failure", async () => {
    vi.stubGlobal("navigator", { ...navigator, mediaDevices: undefined });
    render(<RecordDialog open projectDir="C:/p" onClose={vi.fn()} />);
    const alert = await screen.findByRole("alert");
    await applyAppStyles();
    expectNormalWhite(alert);
  });

  it("the update bar, beside the raw failure of an update that stays small", async () => {
    render(<UpdateBanner />);
    const line = await screen.findByText(/^Version 0\.30\.0 is available/);
    fireEvent.click(screen.getByRole("button", { name: "Restart & update" }));
    await waitFor(() => screen.getByText(/the signature did not match/));
    await applyAppStyles();
    expectNormalWhite(line);
    expectSmallGrey(screen.getByText(/the signature did not match/));
  });

  it("a confirmation's text, and an empty panel", async () => {
    render(
      <>
        <ConfirmDialog
          open
          title="Delete this chat?"
          confirmLabel="Delete"
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        >
          It will be gone for good.
        </ConfirmDialog>
        <Empty>Nothing in this folder yet.</Empty>
      </>,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText("It will be gone for good."));
    expectNormalWhite(screen.getByText("Nothing in this folder yet."));
  });
});
