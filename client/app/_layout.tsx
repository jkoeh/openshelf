import "../global.css";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { productionPagesRedirect } from "../constants/config";
import { ThemeProvider, useTheme } from "../hooks/useTheme";
import { OwnerProvider } from "../hooks/useOwner";

function ThemedStack() {
  const { colors, theme } = useTheme();

  return (
    <>
      <StatusBar style={theme === "dark" ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      />
    </>
  );
}

export default function RootLayout() {
  const redirect = typeof document === "undefined" ? null : productionPagesRedirect(document.location.href);
  useEffect(() => {
    if (redirect) document.location.replace(redirect);
  }, [redirect]);
  if (redirect) return null;
  return (
    <ThemeProvider>
      <OwnerProvider><ThemedStack /></OwnerProvider>
    </ThemeProvider>
  );
}
