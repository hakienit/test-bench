import { configure } from "@testing-library/react";

// A page test renders the whole page in React's development build under jsdom, so one findBy poll costs tens of
// milliseconds; the one second default only held on an idle machine. Tests wait for the state they need, this is
// only the room for a loaded machine (`pnpm check` runs the other packages' tests beside this one).
configure({ asyncUtilTimeout: 5000 });
