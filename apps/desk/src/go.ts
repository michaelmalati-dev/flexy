// Opening a screen at one thing on it, for buttons deep inside a screen (a
// suggestion card's "Compare the two"). The Shell provides it; a screen that
// can't open the thing just opens.

import { createContext, useContext } from "react";

export type GoTo = (page: string, id?: string, edit?: boolean) => void;
export const GoContext = createContext<GoTo | null>(null);
export const useGo = (): GoTo | null => useContext(GoContext);
