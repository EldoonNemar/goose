import { SVGProps } from "react"
import type { Environment } from "../../../src/shared/config-types"
import { getEnvironmentColor } from "../utils/environmentColors"
import { GOOSE_LOGO_PATH, GOOSE_LOGO_VIEWBOX } from "./gooseLogoPath"

/**
 * ClineLogoVariable component renders the Goose logo with automatic theme adaptation
 * and environment-based color indicators.
 *
 * This component uses VS Code theme variables for the fill color, with environment-specific colors:
 * - Local: yellow/orange (development/experimental)
 * - Staging: blue (stable testing)
 * - Production: gray/white (default icon color)
 *
 * @param {SVGProps<SVGSVGElement> & { environment?: Environment }} props - Standard SVG props plus optional environment
 * @returns {JSX.Element} SVG Goose logo that adapts to VS Code themes and environment
 */
const ClineLogoVariable = (props: SVGProps<SVGSVGElement> & { environment?: Environment }) => {
	const { environment, ...svgProps } = props

	// Determine fill color based on environment
	const fillColor = environment ? getEnvironmentColor(environment) : "var(--vscode-icon-foreground)"

	return (
		<svg
			fill="none"
			height="50"
			role="img"
			viewBox={GOOSE_LOGO_VIEWBOX}
			width="50"
			xmlns="http://www.w3.org/2000/svg"
			{...svgProps}>
			<title>Goose</title>
			<path d={GOOSE_LOGO_PATH} fill={fillColor} fillRule="evenodd" />
		</svg>
	)
}
export default ClineLogoVariable
