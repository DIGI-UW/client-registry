/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching.opensearch;

import java.util.Collection;
import java.util.Map;
import java.util.Set;

import org.apache.lucene.index.LeafReaderContext;
import org.opensearch.common.settings.Settings;
import org.opensearch.plugins.Plugin;
import org.opensearch.plugins.ScriptPlugin;
import org.opensearch.script.ScoreScript;
import org.opensearch.script.ScriptContext;
import org.opensearch.script.ScriptEngine;
import org.opensearch.search.lookup.SearchLookup;
import org.uwdigi.opencr.matching.SimilarityScript;

/**
 * Registers the {@code similarity_scripts} script engine, whose {@code string_similarity} score script is
 * {@link SimilarityScript}. For OpenSearch 2.1 to 2.9, before score script factories were given the IndexSearcher.
 */
public class MatchingPlugin extends Plugin implements ScriptPlugin {

    @Override
    public ScriptEngine getScriptEngine(Settings settings, Collection<ScriptContext<?>> contexts) {
        return new SimilarityScriptEngine();
    }

    private static class SimilarityScriptEngine implements ScriptEngine {

        @Override
        public String getType() {
            return SimilarityScript.LANG;
        }

        @Override
        public <T> T compile(String name, String source, ScriptContext<T> context, Map<String, String> options) {
            if (!context.equals(ScoreScript.CONTEXT)) {
                throw new IllegalArgumentException(getType() + " scripts cannot be used for context [" + context.name + "]");
            }
            if (!SimilarityScript.SOURCE.equals(source)) {
                throw new IllegalArgumentException("Unknown script name " + source);
            }
            ScoreScript.Factory factory = LeafFactory::new;
            return context.factoryClazz.cast(factory);
        }

        @Override
        public Set<ScriptContext<?>> getSupportedContexts() {
            return Set.of(ScoreScript.CONTEXT);
        }
    }

    private static class LeafFactory implements ScoreScript.LeafFactory {
        private final Map<String, Object> params;
        private final SearchLookup lookup;
        private final SimilarityScript script;

        LeafFactory(Map<String, Object> params, SearchLookup lookup) {
            this.params = params;
            this.lookup = lookup;
            this.script = SimilarityScript.parse(params);
        }

        @Override
        public boolean needs_score() {
            return false;
        }

        @Override
        public ScoreScript newInstance(LeafReaderContext context) {
            return new ScoreScript(params, lookup, context) {
                @Override
                public double execute(ExplanationHolder explanation) {
                    // The lookup's source is positioned on the current document by setDocument.
                    return script.score(lookup.source()::get);
                }
            };
        }
    }
}
