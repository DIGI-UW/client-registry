/*
 * SPDX-License-Identifier: Apache-2.0
 */
package org.uwdigi.opencr.matching.elasticsearch;

import java.util.Collection;
import java.util.Collections;
import java.util.Map;
import java.util.Set;

import org.elasticsearch.common.settings.Settings;
import org.elasticsearch.plugins.Plugin;
import org.elasticsearch.plugins.ScriptPlugin;
import org.elasticsearch.script.DocReader;
import org.elasticsearch.script.ScoreScript;
import org.elasticsearch.script.ScriptContext;
import org.elasticsearch.script.ScriptEngine;
import org.elasticsearch.search.lookup.SearchLookup;
import org.uwdigi.opencr.matching.SimilarityScript;

/**
 * Registers the {@code similarity_scripts} script engine, whose {@code string_similarity} score script is
 * {@link SimilarityScript}. For Elasticsearch 7.15 to 8.6, where score scripts are created per {@link DocReader} but
 * {@code _source} is still read through the {@link SearchLookup}.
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
            return Collections.singleton(ScoreScript.CONTEXT);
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
        public ScoreScript newInstance(DocReader reader) {
            return new ScoreScript(params, lookup, reader) {
                @Override
                public double execute(ExplanationHolder explanation) {
                    // The lookup's source is positioned on the current document by setDocument.
                    return script.score(lookup.source()::get);
                }
            };
        }
    }
}
