import { createElement, forwardRef, type ForwardRefExoticComponent, type RefAttributes } from "react";
import { DesignIcon, type DesignIconName, type GlyphProps } from "./design-icon";

export type DesignIconComponent = ForwardRefExoticComponent<GlyphProps & RefAttributes<SVGSVGElement>>;

const components = new Map<DesignIconName, DesignIconComponent>();

/** One LakeSpace glyph as a component, usable wherever a lucide icon component is passed. */
export function designIcon(name: DesignIconName): DesignIconComponent {
  let component = components.get(name);
  if (!component) {
    component = forwardRef<SVGSVGElement, GlyphProps>(function Glyph(props, ref) {
      return createElement(DesignIcon, { ...props, ref, name });
    });
    component.displayName = `DesignIcon(${name})`;
    components.set(name, component);
  }
  return component;
}
