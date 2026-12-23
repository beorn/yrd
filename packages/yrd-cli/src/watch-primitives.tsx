/**
 * The page's chrome: a box with its title in the border, and a time whose
 * separators are muted. Each is a composition of silvery's `Box` and `Text`,
 * never a primitive of its own.
 */

import type React from "react"
import { Box, Text } from "silvery"

/** A full round border with a bold title, and text after it, punched into the top edge. */
export function TitledBox({
  title,
  titleSuffix,
  borderColor,
  children,
}: Readonly<{ title: string; titleSuffix: string; borderColor: string; children: React.ReactNode }>) {
  return (
    <Box width="100%" flexDirection="column" minWidth={0} minHeight={0} flexShrink={0}>
      <Box flexDirection="row" width="100%" flexShrink={0} minWidth={0}>
        <Text color={borderColor} flexShrink={0}>
          {"╭─ "}
        </Text>
        <Text color={borderColor} bold flexShrink={0}>
          {title}
        </Text>
        <Text color={borderColor} flexShrink={0}>
          {` ${titleSuffix} `}
        </Text>
        <Box
          height={1}
          flexGrow={1}
          flexShrink={1}
          minWidth={0}
          borderStyle="round"
          borderColor={borderColor}
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
        />
        <Text color={borderColor} flexShrink={0}>
          {"╮"}
        </Text>
      </Box>
      <Box
        borderStyle="round"
        borderTop={false}
        borderColor={borderColor}
        width="100%"
        flexDirection="column"
        minWidth={0}
        minHeight={0}
        paddingX={1}
      >
        {children}
      </Box>
    </Box>
  )
}

/**
 * A time, a date or a duration whose numbers are the reading and whose
 * separators (h, d, m, colon, slash, dash) are muted (25420): `20:41`,
 * `2026-09-23`, `1h05m / 03:02`.
 */
export function TimeText({ text, color }: { text: string; color?: string | undefined }) {
  return (
    <Text {...(color === undefined ? {} : { color })} wrap="truncate">
      {text.split(/(\d+)/u).map((part, index) =>
        part === "" ? null : /^\d+$/u.test(part) ? (
          part
        ) : (
          <Text key={index} color="$fg-muted">
            {part}
          </Text>
        ),
      )}
    </Text>
  )
}
